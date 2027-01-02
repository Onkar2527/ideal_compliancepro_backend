import { Processor, WorkerHost } from '@nestjs/bullmq';
import * as dotenv from 'dotenv';
dotenv.config();
import { Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Job } from 'bullmq';
import { StorageService } from '../../core/storage/storage.service';
import { PdfService } from '../../core/pdf/pdf.service';
import { AiService } from '../../core/ai/ai.service';
import { evaluateCircularApplicability } from '../bank-profile/applicability.util';
import { DatabaseService } from '../../core/database/database.service';

@Processor('circulars', { 
  concurrency: parseInt(process.env.WORKER_CONCURRENCY || '5', 10),
  prefix: process.env.BULL_PREFIX || 'bull'
})
export class CircularsProcessor extends WorkerHost {
  private readonly logger = new Logger(CircularsProcessor.name);

  constructor(
    private readonly storageService: StorageService,
    private readonly pdfService: PdfService,
    private readonly aiService: AiService,
    private readonly db: DatabaseService,
    private readonly eventEmitter: EventEmitter2
  ) {
    super();
  }

  async process(job: Job<any, any, string>): Promise<any> {
    this.logger.log(`[CircularsProcessor] Received job: ${job.name} (Job ID: ${job.id})`);
    try {
      if (job.name === 'processCircularFiles') {
        return await this.processCircularFiles(job.data);
      }
      // Default: 'processCircular' — scraped circulars with a single pdf_url
      return await this.processCircular(job.data);
    } catch (err) {
      this.logger.error(`[CircularsProcessor] Job ${job.name} (ID: ${job.id}) failed with error`, err);
      throw err;
    }
  }

  // ─── Handler: manual upload (multiple files by MinIO URL) ───────────────────
  private async processCircularFiles(data: { circularId: number; fileUrls: string[] }): Promise<void> {
    this.logger.log(`[CircularsProcessor] processCircularFiles started for Circular ID: ${data.circularId}, Files: ${data.fileUrls.length}`);
    
    // Check if withdrawn
    const circularData = await this.db.query(`SELECT is_withdrawn FROM circular WHERE id = $1`, [data.circularId]);
    if (circularData.rows[0]?.is_withdrawn) {
      this.logger.log(`[CircularsProcessor] Circular ${data.circularId} is withdrawn. Skipping AI extraction.`);
      await this.logProgress(data.circularId, 'COMPLETED', `Circular is withdrawn. No tasks will be created.`);
      return;
    }

    await this.logProgress(data.circularId, 'PROCESSING', `Starting to process ${data.fileUrls.length} file(s)`);
    let savedCount = 0;
    let allExtractedText = '';

    for (const fileUrl of data.fileUrls) {
      const fileName = fileUrl.split('/').pop()!;
      try {
        this.logger.log(`[CircularsProcessor] Processing file: ${fileName}`);
        await this.logProgress(data.circularId, 'PROCESSING', `Downloading ${fileName}...`);
        
        const buffer = await this.downloadFile(fileUrl);
        this.logger.log(`[CircularsProcessor] Downloaded ${fileName} (${buffer.length} bytes)`);

        await this.logProgress(data.circularId, 'PROCESSING', `Extracting OCR text from ${fileName}...`);
        const text = await this.pdfService.extractText(buffer);
        allExtractedText += '\n' + text;
        this.logger.log(`[CircularsProcessor] Extracted ${text.length} characters of text from ${fileName}`);
        
        if (text.length < 50) {
           this.logger.warn(`[CircularsProcessor] Extracted text is unusually short (${text.length} chars). Maybe OCR failed or PDF is image-only?`);
        }

        await this.logProgress(data.circularId, 'PROCESSING', `Querying LLM to extract tasks from ${fileName}...`);
        const startTime = performance.now();
        const extractedData = await this.aiService.extractTasksFromText(text, data.circularId);
        const tasks = extractedData.tasks || [];
        const processingTimeMs = Math.round(performance.now() - startTime);

        this.logger.log(`[CircularsProcessor] AI extracted metadata and ${tasks.length} tasks from ${fileName} in ${processingTimeMs}ms`);
        await this.logProgress(data.circularId, 'PROCESSING', `Found metadata and ${tasks.length} tasks in ${fileName}`);

        let extractedTitle = extractedData.title || null;
        let extractedDesc = extractedData.description || null;

        // Preserve clean existing title (from RBI scraper table or manual title)
        const existingCircRes = await this.db.query(`SELECT title, reference_no FROM circular WHERE id = $1`, [data.circularId]);
        const existingCirc = existingCircRes.rows[0];
        const existingTitle = existingCirc?.title?.trim();
        const finalTitle = (existingTitle && existingTitle !== 'Untitled Circular' && existingTitle !== 'Automated scrape from RBI website')
          ? existingTitle
          : (extractedTitle || existingTitle || 'Circular');

        await this.db.query(
          `UPDATE circular SET 
            reference_no = COALESCE($1, reference_no), 
            priority = COALESCE($2, priority),
            circular_type = COALESCE($3, circular_type),
            description = COALESCE($4, description),
            is_penalty_applicable = COALESCE($5, is_penalty_applicable),
            penalty_amount = COALESCE($6, penalty_amount),
            penalty_description = COALESCE($7, penalty_description),
            title = $8,
            published_date = COALESCE($10, published_date),
            category = COALESCE($11, category)
           WHERE id = $9`,
          [
            extractedData.reference_no || (extractedData as any).referenceNo || null,
            extractedData.priority,
            extractedData.circular_type,
            extractedDesc || 'Automated scrape from RBI website',
            extractedData.is_penalty_applicable,
            extractedData.penalty_amount,
            extractedData.penalty_description,
            finalTitle,
            data.circularId,
            extractedData.published_date || null,
            extractedData.category || null
          ]
        );

        // Auto-evaluate applicability against active Bank Profile (UCB tier, DCCB, Credit Society, etc.)
        try {
          const profileRes = await this.db.query(`SELECT * FROM bank_profile WHERE id = 1 LIMIT 1`);
          if (profileRes.rows.length > 0) {
            const authRes = await this.db.query(
              `SELECT a.name FROM circular c LEFT JOIN authority a ON a.id = c.authority_id WHERE c.id = $1`,
              [data.circularId],
            );
            const appRes = evaluateCircularApplicability(profileRes.rows[0], {
              category: extractedData.category,
              title: finalTitle,
              authority_name: authRes.rows[0]?.name || null,
            });
            await this.db.query(
              `UPDATE circular
               SET is_applicable = $1,
                   applicability_reason = $2,
                   applicability_source = 'AUTO'
               WHERE id = $3 AND COALESCE(applicability_source, 'AUTO') <> 'MANUAL_LOCK'`,
              [appRes.is_applicable, appRes.reason, data.circularId],
            );
            await this.logProgress(
              data.circularId,
              'PROCESSING',
              `Auto-applicability: ${appRes.is_applicable ? 'APPLICABLE' : 'NOT APPLICABLE'} — ${appRes.reason}`,
            );
          }
        } catch (appErr: any) {
          this.logger.warn(`Auto-applicability skipped for circular #${data.circularId}: ${appErr?.message || appErr}`);
        }
        
        await this.db.query(
          `UPDATE circular_file SET processing_time_ms = $1 WHERE circular_id = $2 AND file_name = $3`,
          [processingTimeMs, data.circularId, fileName]
        );
        await this.logProgress(data.circularId, 'PROCESSING', `Completed processing file ${fileName} (Time taken: ${processingTimeMs}ms)`);

        // Generate tasks automatically through AI
        for (const task of tasks) {
          if (await this.saveTask(data.circularId, task, extractedData.priority, text, extractedData.reference_no || existingCirc?.reference_no)) savedCount++;
        }
      } catch (err: any) {
        this.logger.error(`[CircularsProcessor] Error processing file ${fileName}`, err);
        await this.logProgress(data.circularId, 'PROCESSING', `Failed to process file ${fileName}: ${err.message}`);
        // Continue with remaining files — one bad file should not abort the whole job
      }
    }

    // ── Amendment Detection ──────────────────────────────────────────────────
    if (allExtractedText.trim().length > 50) {
      await this.logProgress(data.circularId, 'PROCESSING', `🔍 Checking if this circular is an amendment...`);
      try {
        const amendmentResult = await this.aiService.detectAmendment(allExtractedText);

        if (amendmentResult.isAmendment) {
          await this.logProgress(data.circularId, 'PROCESSING',
            `✏️ Amendment detected. Looking for original circular(s)...\nNotes: ${amendmentResult.notes || 'N/A'}`
          );

          let foundCount = 0;
          let notFoundCount = 0;
          const refs = amendmentResult.originalReferences || [];
          
          for (const ref of refs) {
            // Try to find the original circular
            const originalCircular = await this.findOriginalCircular(
              ref.referenceNo,
              ref.title,
              data.circularId
            );

            if (originalCircular) {
              // Link them in circular_amendment table
              await this.db.query(
                `INSERT INTO circular_amendment (original_circular_id, amendment_circular_id)
                 VALUES ($1, $2) ON CONFLICT DO NOTHING`,
                [originalCircular.id, data.circularId]
              );
              foundCount++;
              await this.logProgress(data.circularId, 'PROCESSING',
                `✅ Amendment linked to original circular #${originalCircular.id}: "${originalCircular.title}"`
              );
            } else {
              notFoundCount++;
              await this.logProgress(data.circularId, 'PROCESSING',
                `⚠️ Original circular NOT found for Reference: ${ref.referenceNo || 'N/A'}, Title: ${ref.title || 'N/A'}`
              );
            }
          }

          if (foundCount > 0) {
            // Mark this circular as an amendment
            await this.db.query(
              `UPDATE circular SET circular_nature = 'AMENDMENT', amendment_notes = $1 WHERE id = $2`,
              [amendmentResult.notes || null, data.circularId]
            );
          } else {
            // No originals found
            await this.db.query(
              `UPDATE circular SET circular_nature = 'AMENDMENT_NOT_FOUND', amendment_notes = $1 WHERE id = $2`,
              [amendmentResult.notes || null, data.circularId]
            );
          }
        } else {
          await this.logProgress(data.circularId, 'PROCESSING', `✅ Circular is original (not an amendment).`);
        }
      } catch (amendErr: any) {
        this.logger.warn(`[CircularsProcessor] Amendment detection failed: ${amendErr.message}`);
        await this.logProgress(data.circularId, 'PROCESSING', `⚠️ Amendment detection skipped: ${amendErr.message}`);
      }
    }

    this.logger.log(`[CircularsProcessor] processCircularFiles finished. Saved ${savedCount} tasks total.`);
    await this.logProgress(data.circularId, 'COMPLETED', `Finished processing. ${savedCount} task(s) saved.`);
  }

  /**
   * Find the original circular being amended — pure SQL, zero vectors, zero AI calls.
   *
   * Tier 1: Exact match on reference_no (most reliable for regulatory circulars)
   * Tier 2: Normalized ref-number pattern match (handles spacing/formatting differences)
   * Tier 3: PostgreSQL full-text search on title (built-in, free, fast)
   */
  private async findOriginalCircular(
    refNo?: string,
    title?: string,
    excludeId?: number
  ): Promise<{ id: number; title: string } | null> {
    const exclude = excludeId ?? 0;

    // ── Tier 1: Exact reference_no match ──────────────────────────────────────
    if (refNo) {
      const exactResult = await this.db.query(
        `SELECT id, title FROM circular
         WHERE LOWER(REPLACE(reference_no, ' ', '')) = LOWER(REPLACE($1, ' ', ''))
           AND id != $2
           AND published_date <= COALESCE((SELECT published_date FROM circular WHERE id = $2), NOW())
         LIMIT 1`,
        [refNo.trim(), exclude]
      );
      if (exactResult.rows.length > 0) {
        this.logger.log(`[findOriginalCircular] Tier1 hit: #${exactResult.rows[0].id}`);
        return exactResult.rows[0];
      }

      // ── Tier 2: Partial reference_no match (handles truncated refs) ──────────
      const partialResult = await this.db.query(
        `SELECT id, title FROM circular
         WHERE reference_no ILIKE $1
           AND id != $2
           AND published_date <= COALESCE((SELECT published_date FROM circular WHERE id = $2), NOW())
         ORDER BY published_date DESC
         LIMIT 1`,
        [`%${refNo.trim().replace(/[\/\-]/g, '%')}%`, exclude]
      );
      if (partialResult.rows.length > 0) {
        this.logger.log(`[findOriginalCircular] Tier2 hit: #${partialResult.rows[0].id}`);
        return partialResult.rows[0];
      }
    }

    // ── Tier 3: PostgreSQL full-text search on title ───────────────────────────
    if (title) {
      const cleanWords = title
        .replace(/\b(amendment|amending|amend|directions|circular|guidelines|master|rbi|dated|january|february|march|april|may|june|july|august|september|october|november|december|\d{4})\b/gi, '')
        .replace(/[^a-zA-Z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

      if (cleanWords.length > 3) {
        const tsQuery = cleanWords.split(' ')
          .filter(w => w.length > 2)
          .slice(0, 6)
          .join(' & ');

        const ftsResult = await this.db.query(
          `SELECT id, title,
                  ts_rank(to_tsvector('english', title), to_tsquery('english', $1)) AS rank
           FROM circular
           WHERE to_tsvector('english', title) @@ to_tsquery('english', $1)
             AND id != $2
             AND published_date <= COALESCE((SELECT published_date FROM circular WHERE id = $2), NOW())
           ORDER BY rank DESC, published_date DESC
           LIMIT 1`,
          [tsQuery, exclude]
        );
        if (ftsResult.rows.length > 0 && ftsResult.rows[0].rank >= 0.1) {
          this.logger.log(`[findOriginalCircular] Tier3 FTS hit: #${ftsResult.rows[0].id}`);
          return ftsResult.rows[0];
        }
      }
    }

    return null;
  }

  // ─── Handler: scraper pipeline (single circular with pdf_url) ───────────────
  private async processCircular(circular: any): Promise<void> {
    await this.logProgress(circular.id, 'PROCESSING', `Starting scraper pipeline for circular: ${circular.title}`);

    // Check if withdrawn
    const circularData = await this.db.query(`SELECT is_withdrawn FROM circular WHERE id = $1`, [circular.id]);
    if (circularData.rows[0]?.is_withdrawn) {
      this.logger.log(`[CircularsProcessor] Circular ${circular.id} is withdrawn. Skipping AI extraction.`);
      await this.logProgress(circular.id, 'COMPLETED', `Circular is withdrawn. No tasks will be created.`);
      return;
    }

    try {
      await this.logProgress(circular.id, 'PROCESSING', `Downloading PDF...`);
      const buffer = await this.downloadFile(circular.pdf_url);

      await this.logProgress(circular.id, 'PROCESSING', `Extracting text...`);
      const text = await this.pdfService.extractText(buffer);

      await this.logProgress(circular.id, 'PROCESSING', `Extracting tasks via Qwen...`);
      const extractedData = await this.aiService.extractTasksFromText(text);
      const tasks = extractedData.tasks || [];
      await this.logProgress(circular.id, 'PROCESSING', `Found metadata and ${tasks.length} tasks`);

      let extractedTitle = extractedData.title || null;
      let extractedDesc = extractedData.description || null;

      // Preserve clean existing title (from RBI scraper table or initial title)
      const existingCircRes = await this.db.query(`SELECT title, reference_no FROM circular WHERE id = $1`, [circular.id]);
      const existingCirc = existingCircRes.rows[0];
      const existingTitle = existingCirc?.title?.trim() || circular.title?.trim();
      const finalTitle = (existingTitle && existingTitle !== 'Untitled Circular' && existingTitle !== 'Automated scrape from RBI website')
        ? existingTitle
        : (extractedTitle || existingTitle || 'Circular');

      await this.db.query(
        `UPDATE circular SET 
          reference_no = COALESCE($1, reference_no), 
          priority = COALESCE($2, priority),
          circular_type = COALESCE($3, circular_type),
          description = COALESCE($4, description),
          is_penalty_applicable = COALESCE($5, is_penalty_applicable),
          penalty_amount = COALESCE($6, penalty_amount),
          penalty_description = COALESCE($7, penalty_description),
          title = $8,
          published_date = COALESCE($10, published_date),
          category = COALESCE($11, category)
         WHERE id = $9`,
        [
          extractedData.reference_no || (extractedData as any).referenceNo || null,
          extractedData.priority,
          extractedData.circular_type,
          extractedDesc || 'Automated scrape from RBI website',
          extractedData.is_penalty_applicable,
          extractedData.penalty_amount,
          extractedData.penalty_description,
          finalTitle,
          circular.id,
          extractedData.published_date || null,
          extractedData.category || null
        ]
      );

      // Generate tasks automatically through AI
      let savedCount = 0;
      for (const task of tasks) {
        if (await this.saveTask(circular.id, task, extractedData.priority, text, extractedData.reference_no)) savedCount++;
      }

      await this.logProgress(circular.id, 'COMPLETED', `Finished circular processing: AI metadata updated and ${savedCount} tasks generated successfully`);
    } catch (error: any) {
      await this.logProgress(circular.id, 'FAILED', `Processing failed: ${error.message}`);
      throw error; // rethrow so BullMQ retries the job
    }
  }

  // ─── Shared helpers ──────────────────────────────────────────────────────────

  private async logProgress(circularId: number, status: 'QUEUED' | 'PROCESSING' | 'COMPLETED' | 'FAILED', message: string): Promise<void> {
    this.logger.log(`[Circular ${circularId}] ${status}: ${message}`);
    
    // Broadcast immediately to SSE listeners
    this.eventEmitter.emit(`ai.stream.${circularId}`, { status, message });
    
    // Log history
    await this.db.query(
      `INSERT INTO circular_log (circular_id, status, message) VALUES ($1, $2, $3)`,
      [circularId, status, message]
    );

    // Always update the overall status during transitions
    await this.db.query(
      `UPDATE circular SET ai_processing_status = $1 WHERE id = $2`,
      [status, circularId]
    );
  }

  private async downloadFile(fileUrl: string): Promise<Buffer> {
    const stream = await this.storageService.getFileStream(fileUrl);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  private async resolveTaskHeaderId(task: { header_id?: number | null; header_name?: string | null }): Promise<number | null> {
    if (task.header_id !== undefined && task.header_id !== null && !isNaN(Number(task.header_id))) {
      const check = await this.db.query(`SELECT id FROM task_header WHERE id = $1 LIMIT 1`, [Number(task.header_id)]);
      if (check.rows.length > 0) return Number(check.rows[0].id);
    }
    const headerName = task.header_name?.trim();
    if (headerName) {
      const byName = await this.db.query(`SELECT id FROM task_header WHERE LOWER(name) = LOWER($1) LIMIT 1`, [headerName]);
      if (byName.rows.length > 0) return Number(byName.rows[0].id);
    }
    return null;
  }

  private verifyExcerptInText(excerpt: string | null | undefined, fullText: string | undefined): boolean {
    if (!excerpt || !fullText) return false;
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const normExcerpt = norm(excerpt);
    const normFull = norm(fullText);
    if (normExcerpt.length < 18) return false;
    if (normFull.includes(normExcerpt)) return true;
    // Allow partial match if first 60% of words appear verbatim
    const words = normExcerpt.split(' ');
    const snippet = words.slice(0, Math.max(6, Math.floor(words.length * 0.6))).join(' ');
    return snippet.length >= 20 && normFull.includes(snippet);
  }

  private async saveTask(
    circularId: number,
    task: {
      description?: string;
      title?: string | null;
      header_id?: number | null;
      header_name?: string | null;
      priority?: string | null;
      source_paragraph?: string | null;
      source_page?: number | null;
      source_excerpt?: string | null;
      frequency?: string | null;
      deadline_text?: string | null;
      requires_cbs_change?: boolean | null;
    },
    fallbackPriority?: string | null,
    rawPdfText?: string,
    referenceNo?: string | null,
  ): Promise<boolean> {
    const description = task?.description?.trim();
    if (!description) return false;

    const headerId = await this.resolveTaskHeaderId(task);
    const priority = task?.priority?.trim() || fallbackPriority?.trim() || 'Medium';

    // Save linked regulatory obligation first (Option B architecture)
    let obligationId: number | null = null;
    try {
      const citationVerified = this.verifyExcerptInText(task?.source_excerpt, rawPdfText);
      const verificationStatus = citationVerified ? 'AI_EXTRACTED' : 'NEEDS_CLARIFICATION';
      const countRes = await this.db.query(
        `SELECT COUNT(*)::int AS cnt FROM circular_obligation WHERE circular_id = $1`,
        [circularId],
      );
      const nextNum = String((countRes.rows[0]?.cnt || 0) + 1).padStart(2, '0');
      const refSlug = (referenceNo || `C${circularId}`)
        .replace(/[^a-zA-Z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40)
        .toUpperCase();
      const obligationCode = `OBL-${refSlug}-${circularId}-${nextNum}`;
      const oblTitle = task?.title?.trim() || description.slice(0, 90);
      const sourcePage =
        task?.source_page !== undefined && task?.source_page !== null && !isNaN(Number(task.source_page))
          ? Number(task.source_page)
          : null;

      // Check if an identical obligation already exists for this circular (dedup guard)
      const dupRes = await this.db.query(
        `SELECT id FROM circular_obligation
         WHERE circular_id = $1
           AND LOWER(REGEXP_REPLACE(TRIM(obligation_text), '\\s+', ' ', 'g')) = LOWER(REGEXP_REPLACE(TRIM($2), '\\s+', ' ', 'g'))
         LIMIT 1`,
        [circularId, description],
      );
      if (dupRes.rows.length > 0) {
        obligationId = dupRes.rows[0].id;
      } else {
        const oblRes = await this.db.query(
          `INSERT INTO circular_obligation (
             circular_id, obligation_code, title, obligation_text,
             source_paragraph, source_page, source_excerpt, citation_verified,
             department_header_id, priority, frequency, deadline_text,
             requires_cbs_change, verification_status
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [
            circularId,
            obligationCode,
            oblTitle,
            description,
            task?.source_paragraph?.trim() || null,
            sourcePage,
            task?.source_excerpt?.trim() || null,
            citationVerified,
            headerId,
            priority,
            task?.frequency?.trim() || null,
            task?.deadline_text?.trim() || null,
            Boolean(task?.requires_cbs_change),
            verificationStatus,
          ],
        );
        obligationId = oblRes.rows[0]?.id ?? null;
      }
    } catch (oblErr: any) {
      this.logger.warn(`Failed to save circular_obligation for circular #${circularId}: ${oblErr?.message || oblErr}`);
    }

    try {
      if (process.env.ENABLE_OLLAMA === 'true') {
        try {
          const embedding = await this.aiService.generateEmbedding(description);
          const embeddingString = `[${embedding.join(',')}]`;
          await this.db.query(
            `INSERT INTO compliance_task (circular_id, description, header_id, priority, status, embedding, obligation_id)
             VALUES ($1, $2, $3, $4, 'PENDING', $5, $6)`,
            [circularId, description, headerId, priority, embeddingString, obligationId],
          );
          return true;
        } catch (embErr) {
          // Fall through to plain insert
        }
      }

      await this.db.query(
        `INSERT INTO compliance_task (circular_id, description, header_id, priority, status, obligation_id)
         VALUES ($1, $2, $3, $4, 'PENDING', $5)`,
        [circularId, description, headerId, priority, obligationId],
      );
      return true;
    } catch (saveErr: any) {
      this.logger.error(`Failed to save task: ${saveErr.message}`);
      return false;
    }
  }
}
