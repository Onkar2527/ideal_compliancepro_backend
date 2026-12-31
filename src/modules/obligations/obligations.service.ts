import { Injectable, Logger, OnModuleInit, NotFoundException } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';
import { DatabaseService } from '../../core/database/database.service';
import { AiService } from '../../core/ai/ai.service';
import { PdfService } from '../../core/pdf/pdf.service';

export interface ObligationFilter {
  page?: number;
  limit?: number;
  search?: string;
  circularId?: number;
  authorityId?: number;
  headerId?: number;
  priority?: string;
  verificationStatus?: string;
  citationVerified?: string;
  requiresCbsChange?: string;
}

export interface CreateObligationInput {
  circular_id: number;
  obligation_code?: string | null;
  title?: string | null;
  obligation_text: string;
  source_paragraph?: string | null;
  source_page?: number | null;
  source_excerpt?: string | null;
  citation_verified?: boolean;
  department_header_id?: number | null;
  priority?: string | null;
  frequency?: string | null;
  deadline_text?: string | null;
  applicability_scope?: string | null;
  requires_cbs_change?: boolean;
  verification_status?: string;
}

@Injectable()
export class ObligationsService implements OnModuleInit {
  private readonly logger = new Logger(ObligationsService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly aiService: AiService,
    private readonly pdfService: PdfService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.ensureSchema();
  }

  async ensureSchema(): Promise<void> {
    try {
      await this.db.query(`
        CREATE TABLE IF NOT EXISTS circular_obligation (
          id                   SERIAL PRIMARY KEY,
          circular_id          INT NOT NULL REFERENCES circular(id) ON DELETE CASCADE,
          obligation_code      VARCHAR(100) UNIQUE,
          title                VARCHAR(255),
          obligation_text      TEXT NOT NULL,
          source_paragraph     VARCHAR(120),
          source_page          INT,
          source_excerpt       TEXT,
          citation_verified    BOOLEAN NOT NULL DEFAULT FALSE,
          department_header_id INT REFERENCES task_header(id) ON DELETE SET NULL,
          priority             VARCHAR(32) DEFAULT 'Medium',
          frequency            VARCHAR(64),
          deadline_text        VARCHAR(255),
          applicability_scope  TEXT,
          requires_cbs_change  BOOLEAN NOT NULL DEFAULT FALSE,
          verification_status  VARCHAR(32) NOT NULL DEFAULT 'AI_EXTRACTED',
          verified_by          VARCHAR(120),
          verified_at          TIMESTAMPTZ,
          created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      await this.db.query(`CREATE INDEX IF NOT EXISTS idx_circular_obligation_circular_id ON circular_obligation(circular_id);`);
      await this.db.query(`CREATE INDEX IF NOT EXISTS idx_circular_obligation_status ON circular_obligation(verification_status);`);
      await this.db.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_circular_obligation_dedup
        ON circular_obligation (circular_id, md5(LOWER(REGEXP_REPLACE(TRIM(obligation_text), '\\s+', ' ', 'g'))));
      `);
      await this.db.query(`ALTER TABLE compliance_task ADD COLUMN IF NOT EXISTS obligation_id INT REFERENCES circular_obligation(id) ON DELETE SET NULL;`);
      await this.db.query(`CREATE INDEX IF NOT EXISTS idx_compliance_task_obligation_id ON compliance_task(obligation_id);`);
      this.logger.log('Obligation Library schema verified.');
    } catch (err: any) {
      this.logger.warn(`Could not auto-verify circular_obligation schema: ${err?.message || err}`);
    }
  }

  async list(filter: ObligationFilter, userRole?: string) {
    const page = Math.max(1, Number(filter.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(filter.limit) || 20));
    const offset = (page - 1) * limit;

    const conditions: string[] = [];
    const params: any[] = [];

    const role = String(userRole || '').toLowerCase().trim();
    const canSeeUnverified = role === 'cco' || role === 'cco_reviewer' || role === 'admin';
    if (!canSeeUnverified) {
      conditions.push(`o.verification_status IN ('CCO_VERIFIED', 'CO_VERIFIED')`);
    }

    if (filter.circularId) {
      params.push(Number(filter.circularId));
      conditions.push(`o.circular_id = $${params.length}`);
    }
    if (filter.authorityId) {
      params.push(Number(filter.authorityId));
      conditions.push(`c.authority_id = $${params.length}`);
    }
    if (filter.headerId) {
      params.push(Number(filter.headerId));
      conditions.push(`o.department_header_id = $${params.length}`);
    }
    if (filter.priority) {
      params.push(String(filter.priority).trim());
      conditions.push(`LOWER(o.priority) = LOWER($${params.length})`);
    }
    if (filter.verificationStatus) {
      params.push(String(filter.verificationStatus).trim());
      conditions.push(`o.verification_status = $${params.length}`);
    }
    if (filter.citationVerified === 'true' || filter.citationVerified === 'false') {
      params.push(filter.citationVerified === 'true');
      conditions.push(`o.citation_verified = $${params.length}`);
    }
    if (filter.requiresCbsChange === 'true' || filter.requiresCbsChange === 'false') {
      params.push(filter.requiresCbsChange === 'true');
      conditions.push(`o.requires_cbs_change = $${params.length}`);
    }
    if (filter.search && filter.search.trim()) {
      params.push(`%${filter.search.trim().toLowerCase()}%`);
      const idx = params.length;
      conditions.push(
        `(LOWER(o.obligation_text) LIKE $${idx} OR LOWER(COALESCE(o.title, '')) LIKE $${idx} OR LOWER(COALESCE(o.obligation_code, '')) LIKE $${idx} OR LOWER(COALESCE(o.source_paragraph, '')) LIKE $${idx} OR LOWER(COALESCE(o.source_excerpt, '')) LIKE $${idx} OR LOWER(COALESCE(c.title, '')) LIKE $${idx} OR LOWER(COALESCE(c.reference_no, '')) LIKE $${idx})`,
      );
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await this.db.query(
      `SELECT COUNT(*)::int AS total
       FROM circular_obligation o
       LEFT JOIN circular c ON c.id = o.circular_id
       ${whereClause}`,
      params,
    );
    const total = countRes.rows[0]?.total || 0;

    const dataParams = [...params, limit, offset];
    const dataRes = await this.db.query(
      `SELECT o.*,
              c.title AS circular_title,
              c.reference_no AS circular_reference_no,
              c.published_date AS circular_published_date,
              c.pdf_url AS circular_pdf_url,
              a.name AS authority_name,
              th.name AS header_name,
              (SELECT COUNT(*)::int FROM compliance_task t WHERE t.obligation_id = o.id AND t.is_discarded = FALSE) AS task_count
       FROM circular_obligation o
       LEFT JOIN circular c ON c.id = o.circular_id
       LEFT JOIN authority a ON a.id = c.authority_id
       LEFT JOIN task_header th ON th.id = o.department_header_id
       ${whereClause}
       ORDER BY o.circular_id DESC, COALESCE(o.source_page, 9999) ASC, o.id ASC
       LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
      dataParams,
    );

    return { data: dataRes.rows, total, page, limit };
  }

  async getStats(userRole?: string) {
    const role = String(userRole || '').toLowerCase().trim();
    const canSeeUnverified = role === 'cco' || role === 'cco_reviewer' || role === 'admin';
    const whereClause = canSeeUnverified
      ? ''
      : `WHERE verification_status IN ('CCO_VERIFIED', 'CO_VERIFIED')`;
    const res = await this.db.query(`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE citation_verified = TRUE)::int AS citation_verified,
        COUNT(*) FILTER (WHERE verification_status IN ('CCO_VERIFIED', 'CO_VERIFIED'))::int AS co_verified,
        COUNT(*) FILTER (WHERE verification_status = 'NEEDS_CLARIFICATION' OR citation_verified = FALSE)::int AS needs_review,
        COUNT(*) FILTER (WHERE requires_cbs_change = TRUE)::int AS cbs_changes
      FROM circular_obligation
      ${whereClause}
    `);
    return res.rows[0] || {
      total: 0,
      citation_verified: 0,
      co_verified: 0,
      needs_review: 0,
      cbs_changes: 0,
    };
  }

  async listByCircular(circularId: number, userRole?: string) {
    const role = String(userRole || '').toLowerCase().trim();
    const canSeeUnverified = role === 'cco' || role === 'cco_reviewer' || role === 'admin';
    const extraFilter = canSeeUnverified
      ? ''
      : `AND o.verification_status IN ('CCO_VERIFIED', 'CO_VERIFIED')`;
    const res = await this.db.query(
      `SELECT o.*,
              c.title AS circular_title,
              c.reference_no AS circular_reference_no,
              c.pdf_url AS circular_pdf_url,
              a.name AS authority_name,
              th.name AS header_name,
              (SELECT COUNT(*)::int FROM compliance_task t WHERE t.obligation_id = o.id AND t.is_discarded = FALSE) AS task_count
       FROM circular_obligation o
       LEFT JOIN circular c ON c.id = o.circular_id
       LEFT JOIN authority a ON a.id = c.authority_id
       LEFT JOIN task_header th ON th.id = o.department_header_id
       WHERE o.circular_id = $1 ${extraFilter}
       ORDER BY COALESCE(o.source_page, 9999) ASC, o.id ASC`,
      [circularId],
    );
    return res.rows;
  }

  async create(input: CreateObligationInput) {
    const code =
      input.obligation_code?.trim() ||
      `OBL-${input.circular_id}-${Date.now().toString(36).toUpperCase()}`;

    const res = await this.db.query(
      `INSERT INTO circular_obligation (
         circular_id, obligation_code, title, obligation_text,
         source_paragraph, source_page, source_excerpt, citation_verified,
         department_header_id, priority, frequency, deadline_text,
         applicability_scope, requires_cbs_change, verification_status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       RETURNING *`,
      [
        input.circular_id,
        code,
        input.title || null,
        input.obligation_text,
        input.source_paragraph || null,
        input.source_page ?? null,
        input.source_excerpt || null,
        Boolean(input.citation_verified),
        input.department_header_id ?? null,
        input.priority || 'Medium',
        input.frequency || null,
        input.deadline_text || null,
        input.applicability_scope || null,
        Boolean(input.requires_cbs_change),
        input.verification_status || 'AI_EXTRACTED',
      ],
    );
    return res.rows[0];
  }

  async update(id: number, payload: Partial<CreateObligationInput>) {
    const fields: string[] = [];
    const params: any[] = [];
    const allowed: (keyof CreateObligationInput)[] = [
      'title',
      'obligation_text',
      'source_paragraph',
      'source_page',
      'source_excerpt',
      'citation_verified',
      'department_header_id',
      'priority',
      'frequency',
      'deadline_text',
      'applicability_scope',
      'requires_cbs_change',
      'verification_status',
    ];

    for (const key of allowed) {
      if (payload[key] !== undefined) {
        params.push(payload[key]);
        fields.push(`${key} = $${params.length}`);
      }
    }

    if (fields.length === 0) {
      const existing = await this.db.query(`SELECT * FROM circular_obligation WHERE id = $1`, [id]);
      if (!existing.rows.length) throw new NotFoundException(`Obligation #${id} not found`);
      return existing.rows[0];
    }

    fields.push(`updated_at = NOW()`);
    params.push(id);
    const res = await this.db.query(
      `UPDATE circular_obligation SET ${fields.join(', ')} WHERE id = $${params.length} RETURNING *`,
      params,
    );
    if (!res.rows.length) throw new NotFoundException(`Obligation #${id} not found`);
    return res.rows[0];
  }

  async verify(id: number, verifiedBy: string, status: 'CCO_VERIFIED' | 'CO_VERIFIED' | 'NEEDS_CLARIFICATION' | 'SUPERSEDED' = 'CCO_VERIFIED') {
    const normalizedStatus = status === 'CO_VERIFIED' ? 'CCO_VERIFIED' : status;
    const res = await this.db.query(
      `UPDATE circular_obligation
       SET verification_status = $1::varchar,
           citation_verified = CASE WHEN $1::text = 'CCO_VERIFIED' THEN TRUE ELSE citation_verified END,
           verified_by = $2,
           verified_at = NOW(),
           updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [normalizedStatus, verifiedBy || 'CCO', id],
    );
    if (!res.rows.length) throw new NotFoundException(`Obligation #${id} not found`);
    return res.rows[0];
  }

  async remove(id: number) {
    await this.db.query(`DELETE FROM circular_obligation WHERE id = $1`, [id]);
    return { success: true };
  }

  private verifyExcerptInText(excerpt: string | null | undefined, fullText: string | undefined): boolean {
    if (!excerpt || !fullText) return false;
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const normExcerpt = norm(excerpt);
    const normFull = norm(fullText);
    if (normExcerpt.length < 18) return false;
    if (normFull.includes(normExcerpt)) return true;
    const words = normExcerpt.split(' ');
    const snippet = words.slice(0, Math.max(6, Math.floor(words.length * 0.6))).join(' ');
    return snippet.length >= 20 && normFull.includes(snippet);
  }

  private async extractCircularPdfText(circularId: number, pdfUrlFallback?: string | null): Promise<string> {
    let fileUrl: string | null = null;
    const fileRes = await this.db.query(
      `SELECT file_url FROM circular_file WHERE circular_id = $1 ORDER BY id ASC LIMIT 1`,
      [circularId],
    );
    fileUrl = fileRes.rows[0]?.file_url || pdfUrlFallback || null;
    if (!fileUrl) return '';

    let buffer: Buffer | null = null;
    let cleanPath = fileUrl;
    if (fileUrl.startsWith('http://') || fileUrl.startsWith('https://')) {
      cleanPath = new URL(fileUrl).pathname;
    }
    cleanPath = decodeURIComponent(cleanPath).replace(/^\/+/, '');
    const absolutePath = path.join(process.cwd(), cleanPath);

    if (fs.existsSync(absolutePath)) {
      buffer = fs.readFileSync(absolutePath);
    } else if (fileUrl.startsWith('http://') || fileUrl.startsWith('https://')) {
      const resp = await fetch(fileUrl);
      if (resp.ok) {
        buffer = Buffer.from(await resp.arrayBuffer());
      }
    }

    if (!buffer) return '';
    return (await this.pdfService.extractText(buffer)) || '';
  }

  async generateForCircular(circularId: number) {
    const circRes = await this.db.query(
      `SELECT id, title, reference_no, description, priority, pdf_url FROM circular WHERE id = $1`,
      [circularId],
    );
    if (!circRes.rows.length) {
      throw new NotFoundException(`Circular #${circularId} not found`);
    }
    const circ = circRes.rows[0];
    const pdfText = await this.extractCircularPdfText(circularId, circ.pdf_url);
    const sourceText =
      pdfText && pdfText.trim().length >= 100
        ? pdfText
        : `${circ.reference_no ? 'Reference: ' + circ.reference_no + '\n' : ''}Title: ${circ.title}\n${circ.description || ''}`;

    const extracted = await this.aiService.extractTasksFromText(sourceText, circularId);
    const tasks = extracted.tasks || [];
    let created = 0;
    let skipped = 0;

    for (let i = 0; i < tasks.length; i++) {
      const task = tasks[i];
      const cleanDesc = task?.description?.trim();
      if (!cleanDesc) continue;

      // Prevent duplicate obligations for the same circular (normalized text check)
      const dupCheck = await this.db.query(
        `SELECT id FROM circular_obligation
         WHERE circular_id = $1
           AND LOWER(REGEXP_REPLACE(TRIM(obligation_text), '\\s+', ' ', 'g')) = LOWER(REGEXP_REPLACE(TRIM($2), '\\s+', ' ', 'g'))
         LIMIT 1`,
        [circularId, cleanDesc],
      );
      if (dupCheck.rows.length > 0) {
        skipped++;
        continue;
      }

      let headerId: number | null = task.header_id ?? null;
      if (!headerId && task.header_name?.trim()) {
        const hRes = await this.db.query(
          `SELECT id FROM task_header WHERE LOWER(name) = LOWER($1) LIMIT 1`,
          [task.header_name.trim()],
        );
        headerId = hRes.rows[0]?.id ?? null;
      }

      const refSlug = (extracted.reference_no || circ.reference_no || `C${circularId}`)
        .replace(/[^a-zA-Z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 40)
        .toUpperCase();
      const countRes = await this.db.query(
        `SELECT COUNT(*)::int AS cnt FROM circular_obligation WHERE circular_id = $1`,
        [circularId],
      );
      const nextNum = String((countRes.rows[0]?.cnt || 0) + 1).padStart(2, '0');
      const code = `OBL-${refSlug}-${circularId}-${nextNum}`;
      const citationVerified = this.verifyExcerptInText(task.source_excerpt, pdfText);

      const ins = await this.db.query(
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
          code,
          task.title?.trim() || cleanDesc.slice(0, 90),
          cleanDesc,
          task.source_paragraph?.trim() || null,
          task.source_page !== undefined && task.source_page !== null && !isNaN(Number(task.source_page))
            ? Number(task.source_page)
            : null,
          task.source_excerpt?.trim() || null,
          citationVerified,
          headerId,
          task.priority?.trim() || extracted.priority || circ.priority || 'Medium',
          task.frequency?.trim() || null,
          task.deadline_text?.trim() || null,
          Boolean(task.requires_cbs_change),
          citationVerified ? 'AI_EXTRACTED' : 'NEEDS_CLARIFICATION',
        ],
      );
      if (ins.rows.length > 0) created++;
      else skipped++;
    }

    return { circular_id: circularId, title: circ.title, extracted: tasks.length, created, skipped };
  }

  async backfillMonth(yearMonth?: string, limit = 5) {
    const now = new Date();
    const ym =
      yearMonth && /^\d{4}-\d{2}$/.test(yearMonth)
        ? yearMonth
        : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    const [y, m] = ym.split('-').map(Number);
    const startDate = `${y}-${String(m).padStart(2, '0')}-01`;
    const nextMonth = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;

    const circularsRes = await this.db.query(
      `SELECT c.id, c.title, c.reference_no
       FROM circular c
       WHERE c.published_date >= $1 AND c.published_date < $2
         AND NOT EXISTS (
           SELECT 1 FROM circular_obligation o WHERE o.circular_id = c.id
         )
       ORDER BY c.published_date DESC, c.id DESC
       LIMIT $3`,
      [startDate, nextMonth, Math.min(20, Math.max(1, Number(limit) || 5))],
    );

    const results: any[] = [];
    for (const c of circularsRes.rows) {
      try {
        const res = await this.generateForCircular(Number(c.id));
        results.push({ ...res, status: 'OK' });
      } catch (err: any) {
        this.logger.warn(`AI obligation backfill failed for circular #${c.id}: ${err?.message || err}`);
        results.push({ circular_id: c.id, title: c.title, status: 'ERROR', error: err?.message || 'Failed' });
      }
    }

    return { month: ym, processed: results.length, results };
  }
}
