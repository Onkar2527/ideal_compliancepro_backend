import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ConfigService } from '@nestjs/config';
import { DatabaseService } from '../database/database.service';
import { PdfService } from '../pdf/pdf.service';
import { AiUsageService } from './ai-usage.service';
import * as fs from 'fs';
import * as path from 'path';

export interface ExtractedTask {
  description: string;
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
}

export interface ExtractedData {
  reference_no: string | null;
  title?: string | null;
  category?: string | null;
  published_date?: string | null;
  priority: string;
  circular_type: number | null;
  description: string;
  is_penalty_applicable: boolean;
  penalty_amount: number | null;
  penalty_description: string | null;
  tasks: ExtractedTask[];
}

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);
  private ollamaUrl: string;
  private embedModelName: string;

  private provider: string;
  private baseUrl: string;
  private apiKey: string;
  private modelName: string;

  constructor(
    private configService: ConfigService,
    private readonly db: DatabaseService,
    private readonly eventEmitter: EventEmitter2,
    private readonly pdfService: PdfService,
    private readonly aiUsageService: AiUsageService,
  ) {
    this.ollamaUrl = this.configService.get('OLLAMA_URL', 'http://localhost:11434');
    this.embedModelName = this.configService.get('OLLAMA_EMBED_MODEL', 'nomic-embed-text');

    this.provider = this.configService.get('AI_PROVIDER', 'ollama').toLowerCase();
    
    if (this.provider === 'groq') {
      this.baseUrl = 'https://api.groq.com/openai/v1';
      this.apiKey = this.configService.get('GROQ_API_KEY', '');
      this.modelName = this.configService.get('AI_MODEL', 'llama-3.1-8b-instant');
    } else if (this.provider === 'openai') {
      this.baseUrl = 'https://api.openai.com/v1';
      this.apiKey = this.configService.get('OPENAI_API_KEY', '');
      this.modelName = this.configService.get('AI_MODEL', 'gpt-4o-mini');
    } else {
      this.baseUrl = `${this.ollamaUrl}/v1`;
      this.apiKey = 'ollama'; // Ollama doesn't require an API key, but we send a dummy one
      this.modelName = this.configService.get('AI_MODEL', 'llama3');
    }
  }

  private async fetchWithRetry(url: string, options: any, retries = 3): Promise<Response> {
    for (let i = 0; i < retries; i++) {
      const response = await fetch(url, options);
      if (response.status === 429) {
        const errorText = await response.clone().text();
        let waitTime = 3000;
        // Try to parse wait time from groq error e.g. "Please try again in 3.04s."
        const match = errorText.match(/in ([\d.]+)s/);
        if (match && match[1]) {
          waitTime = parseFloat(match[1]) * 1000 + 500; // Add 500ms buffer
        } else {
          waitTime = waitTime * Math.pow(2, i); // Exponential backoff fallback
        }
        this.logger.warn(`Rate limit hit (429). Retrying in ${Math.round(waitTime)}ms... (Attempt ${i + 1}/${retries})`);
        await new Promise(r => setTimeout(r, waitTime));
        continue;
      }
      return response;
    }
    return fetch(url, options); // Final attempt
  }

  // ─── Task Extraction ────────────────────────────────────────────────────────

  async extractTasksFromText(text: string, circularId?: number): Promise<ExtractedData> {
    const alnumLen = String(text || '').replace(/[^a-zA-Z0-9\u0900-\u097F]/g, '').length;
    if (alnumLen < 100) {
      this.logger.warn(
        `[AiService] Skipping task extraction for circular #${circularId || 'N/A'} — only ${alnumLen} readable char(s) extracted (likely scanned/empty PDF).`,
      );
      return {
        reference_no: null,
        title: null,
        category: null,
        published_date: null,
        priority: 'Medium',
        circular_type: null,
        description: '',
        is_penalty_applicable: false,
        penalty_amount: null,
        penalty_description: null,
        tasks: [],
      };
    }

    let categoryEnumStr = "'All Regulated Entities', 'Commercial Banks', 'Small Finance Banks', 'Payments Banks', 'Urban Co-operative Banks', 'Rural Co-operative Banks', 'Regional Rural Banks', 'Non-Banking Financial Companies (NBFCs)', 'Housing Finance Companies (HFCs)', 'All-India Financial Institutions (AIFIs)', 'Authorized Dealers (AD Category-I Banks)', 'Credit Information Companies (CICs)'";
    try {
      const dbCats = await this.db.query(`SELECT name FROM circular_category WHERE is_active = true ORDER BY id ASC;`);
      if (dbCats.rows.length > 0) {
        categoryEnumStr = dbCats.rows.map(r => `'${r.name}'`).join(', ');
      }
    } catch (err) {
      // Fallback to default
    }

    let taskHeaderListStr = '[]';
    try {
      const dbHeaders = await this.db.query(`SELECT id, name FROM task_header ORDER BY id ASC;`);
      if (dbHeaders.rows.length > 0) {
        taskHeaderListStr = dbHeaders.rows.map(r => `${r.id}: "${r.name}"`).join(', ');
      }
    } catch (err) {
      // Fallback: no headers loaded
    }

    const messages = [
      {
        role: 'system',
        content: `You are a senior banking compliance analyst. Read the following regulatory circular and extract metadata and specific actionable compliance tasks.
IMPORTANT: Extract any mandatory regulatory amendments, operational requirements, reporting deadlines, board/committee approvals, system changes, or compliance action items that a regulated bank/financial entity must perform.

Available Task Headers (id: "name"): [${taskHeaderListStr}]

Return ONLY a valid JSON object matching this exact schema:
{
  "reference_no": "string (The official circular reference number, e.g. RBI/2023-24/123 or DOR.ACC.REC.102/21.04.018/2025-26. Look closely at the header and first page, do not return null if a reference number is mentioned) or null",
  "title": "string (The official subject/title of the circular, e.g. Master Direction - Know Your Customer (KYC) Direction, 2016. Do not put reference number here) or null",
  "category": "string (Must be one or more comma-separated values selected STRICTLY from this standardized banking entities list: ${categoryEnumStr}. If addressed to an official new entity type not in this list, return that official entity name)",
  "published_date": "string (The official publication date in YYYY-MM-DD format, e.g. 2026-06-24) or null",
  "priority": "High, Medium, or Low",
  "circular_type": null,
  "description": "A concise 1-2 sentence executive summary of the circular's objective",
  "is_penalty_applicable": boolean,
  "penalty_amount": number (or null),
  "penalty_description": "string (or null)",
  "tasks": [
    {
      "title": "Short 4-8 word obligation title",
      "description": "Clear, actionable, self-contained compliance obligation/task for the bank/department.",
      "header_id": number (The matching id from Available Task Headers above, or null if none fit),
      "header_name": "string (The exact matching name from Available Task Headers above, or null)",
      "priority": "Critical, High, Medium, or Low",
      "source_paragraph": "string (Exact paragraph/clause/section reference, e.g. 'Para 4.2(b)', 'Section 3', or null)",
      "source_page": number (Estimated 1-based PDF page number where this obligation appears, or null),
      "source_excerpt": "string (Short verbatim quote copied directly from the circular text supporting this obligation, 1-2 sentences, or null)",
      "frequency": "string (One-time, Daily, Monthly, Quarterly, Half-yearly, Yearly, or Event-based)",
      "deadline_text": "string (Exact effective date or compliance deadline mentioned, or null)",
      "requires_cbs_change": boolean (true if this requires a CBS/GL/IT system parameter, freeze, validation, or reporting change)
    }
  ]
}
If no explicit tasks are found, formulate 1 to 3 standard review/implementation tasks based on the circular's directions.
No explanation, no markdown code fence, no extra text. Only the JSON object.`,
      },
      {
        role: 'user',
        content: `Circular Text:\n${text.substring(0, 35000)}\n\nJSON:`,
      },
    ];

    console.log(`[AI STAGE 1] Preparing to call ${this.provider.toUpperCase()} /chat/completions (stream: true)...`);
    try {
      const response = await this.fetchWithRetry(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`
        },
        body: JSON.stringify({
          model: this.modelName,
          messages,
          response_format: { type: 'json_object' },
          stream: true,
          ...(this.provider === 'openai' ? {} : { temperature: 0.1 }),
        }),
      });

      console.log(`[AI STAGE 2] Received response from ${this.provider}. Status: ${response.status}`);
      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`${this.provider} API error: ${response.statusText} - ${errorText}`);
      }

      if (circularId) {
        const promptLogMsg = `Sending prompt to ${this.provider.toUpperCase()} AI:\n\nSYSTEM: ${messages[0].content}\n\nUSER: ${messages[1].content}`;
        await this.db.query(
          `INSERT INTO circular_log (circular_id, status, message) VALUES ($1, $2, $3)`,
          [circularId, 'PROCESSING', promptLogMsg]
        );
        this.eventEmitter.emit(`ai.stream.${circularId}`, { status: 'PROCESSING', message: promptLogMsg });
        this.eventEmitter.emit(`ai.stream.${circularId}`, { status: 'START' });
      }

      const reader = (response as any).body?.getReader();
      if (!reader) throw new Error('No stream reader available');

      const decoder = new TextDecoder();
      let fullThinking = ''; 
      let fullContent = '';
      let lineBuffer = '';

      console.log(`[AI STAGE 3] Streaming chunks from ${this.provider}...`);

      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          console.log('[AI STAGE 4] Stream complete.');
          break;
        }

        lineBuffer += decoder.decode(value, { stream: true });

        let newlineIndex;
        while ((newlineIndex = lineBuffer.indexOf('\n')) !== -1) {
          let line = lineBuffer.slice(0, newlineIndex).trim();
          lineBuffer = lineBuffer.slice(newlineIndex + 1);
          
          if (!line) continue;
          if (line.startsWith('data: ')) {
             line = line.substring(6);
          }
          if (line === '[DONE]') continue;

          try {
            const chunk = JSON.parse(line);
            const contentToken: string = chunk.choices?.[0]?.delta?.content || '';

            if (contentToken) {
              fullContent += contentToken;
              if (circularId) {
                // Broadcast content tokens (the actual JSON being generated)
                this.eventEmitter.emit(`ai.stream.${circularId}`, { chunk: contentToken });
              }
            }
          } catch (e) {
            // Ignore malformed chunk lines
          }
        }
      }

      // Flush any remaining buffer
      if (lineBuffer.trim()) {
        try {
          const chunk = JSON.parse(lineBuffer.trim());
          const contentToken: string = chunk.message?.content || '';
          if (contentToken) fullContent += contentToken;
        } catch (_) {}
      }

      if (circularId) {
        // Save thinking chain to DB so it shows in the permanent logs
        if (fullThinking.trim()) {
          await this.db.query(
            `INSERT INTO circular_log (circular_id, status, message) VALUES ($1, $2, $3)`,
            [circularId, 'PROCESSING', `🧠 AI Chain of Thought:\n${fullThinking.trim()}`]
          );
          this.eventEmitter.emit(`ai.stream.${circularId}`, {
            status: 'PROCESSING',
            message: `🧠 AI Chain of Thought:\n${fullThinking.trim()}`
          });
        }
        // Save final AI output to DB
        if (fullContent.trim()) {
          await this.db.query(
            `INSERT INTO circular_log (circular_id, status, message) VALUES ($1, $2, $3)`,
            [circularId, 'PROCESSING', `📤 AI Output:\n${fullContent.trim()}`]
          );
          this.eventEmitter.emit(`ai.stream.${circularId}`, {
            status: 'PROCESSING',
            message: `📤 AI Output:\n${fullContent.trim()}`
          });
        }
        this.eventEmitter.emit(`ai.stream.${circularId}`, { status: 'END' });
      }

      console.log('\n\n--- RAW THINKING START ---');
      console.log(fullThinking);
      console.log('--- RAW THINKING END ---');
      console.log('\n--- RAW CONTENT START ---');
      console.log(fullContent);
      console.log('--- RAW CONTENT END ---\n\n');

      console.log('[AI STAGE 5] Extracting JSON from content...');
      void this.aiUsageService.recordUsage({
        circularId: circularId || null,
        provider: this.provider,
        modelName: this.modelName,
        operation: 'extract_tasks',
        inputChars: (text?.length || 0) + 1200,
        outputChars: (fullThinking?.length || 0) + (fullContent?.length || 0),
      });
      let jsonToParse = fullContent.trim();

      // Strip markdown code blocks if model added them
      const markdownMatch = jsonToParse.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
      if (markdownMatch) {
        console.log('[AI DEBUG] Markdown block found.');
        jsonToParse = markdownMatch[1].trim();
      } else {
        // Fallback: find the first { ... } block
        const firstBracket = jsonToParse.indexOf('{');
        const lastBracket = jsonToParse.lastIndexOf('}');
        if (firstBracket !== -1 && lastBracket > firstBracket) {
          console.log(`[AI DEBUG] Bracket extraction: [${firstBracket}..${lastBracket}]`);
          jsonToParse = jsonToParse.substring(firstBracket, lastBracket + 1);
        } else {
          console.log('[AI DEBUG] No valid brackets found!');
        }
      }

      console.log('[AI STAGE 6] Parsing JSON...');
      console.log(jsonToParse);

      try {
        const parsed = JSON.parse(jsonToParse);
        console.log('[AI STAGE 7] JSON parsed successfully!');

        // Auto-register any newly discovered category in circular_category table
        if (parsed.category) {
          const catList = String(parsed.category).split(',').map(c => c.trim()).filter(Boolean);
          for (const catName of catList) {
            await this.db.query(
              `INSERT INTO circular_category (name, description) VALUES ($1, 'Auto-discovered category') ON CONFLICT (name) DO NOTHING;`,
              [catName]
            ).catch(() => {});
          }
        }

        return {
          reference_no: parsed.reference_no || null,
          title: parsed.title || null,
          category: parsed.category || null,
          published_date: parsed.published_date || null,
          priority: parsed.priority || 'General',
          circular_type: parsed.circular_type || null,
          description: parsed.description || '',
          is_penalty_applicable: !!parsed.is_penalty_applicable,
          penalty_amount: parsed.penalty_amount || null,
          penalty_description: parsed.penalty_description || null,
          tasks: Array.isArray(parsed.tasks)
            ? parsed.tasks
                .filter((item: any) => item && String(item.description || '').trim().length > 0)
                .map((item: any) => ({
                  title: item.title ? String(item.title).trim() : null,
                  description: String(item.description || '').trim(),
                  header_id:
                    item.header_id !== undefined && item.header_id !== null && !isNaN(Number(item.header_id))
                      ? Number(item.header_id)
                      : null,
                  header_name: item.header_name ? String(item.header_name).trim() : null,
                  priority: item.priority ? String(item.priority).trim() : null,
                  source_paragraph: item.source_paragraph ? String(item.source_paragraph).trim() : null,
                  source_page:
                    item.source_page !== undefined && item.source_page !== null && !isNaN(Number(item.source_page))
                      ? Number(item.source_page)
                      : null,
                  source_excerpt: item.source_excerpt ? String(item.source_excerpt).trim() : null,
                  frequency: item.frequency ? String(item.frequency).trim() : null,
                  deadline_text: item.deadline_text ? String(item.deadline_text).trim() : null,
                  requires_cbs_change: Boolean(item.requires_cbs_change),
                }))
            : []
        };
      } catch (err) {
        console.log('[AI STAGE 7 ERROR] JSON Parse failed!');
        console.error(err);
        this.logger.error(`Failed to parse LLM JSON. Content was:\n${fullContent}`);
        if (circularId) {
          await this.db.query(
            `INSERT INTO circular_log (circular_id, status, message) VALUES ($1, $2, $3)`,
            [circularId, 'FAILED', `JSON Parse Error. AI Output:\n${fullContent.substring(0, 2000)}`]
          );
        }
        return {
          reference_no: null,
          priority: 'General',
          circular_type: null,
          description: '',
          is_penalty_applicable: false,
          penalty_amount: null,
          penalty_description: null,
          tasks: []
        };
      }
    } catch (error) {
      console.log('[AI GLOBAL ERROR]');
      console.error(error);
      this.logger.error('Failed to extract tasks from text', error);
      throw error;
    }
  }

  // ─── Amendment Detection ─────────────────────────────────────────────────────

  /**
   * Detects whether a circular is an amendment to an existing one.
   * Uses fast non-streaming call with think:false for speed.
   */
  async detectAmendment(text: string): Promise<{
    isAmendment: boolean;
    originalReferences?: { referenceNo: string; title: string }[];
    notes?: string;
  }> {
    const messages = [
      {
        role: 'system',
        content: `You are a compliance document analyst. Analyze the given regulatory circular and determine if it is an amendment or modification to previously issued circulars.
Return ONLY a valid JSON object with these fields:
{
  "isAmendment": true or false,
  "originalReferences": [
    {
      "referenceNo": "the reference number of the original circular being amended (e.g. RBI/2025-26/150)",
      "title": "the title or subject of the original circular being amended"
    }
  ],
  "notes": "brief description of what this amendment changes, or null"
}
If it is not an amendment, return an empty array for originalReferences.
No explanation, no markdown. Only the JSON object.`,
      },
      {
        role: 'user',
        content: `Circular Text:\n${text.substring(0, 4000)}`,
      },
    ];

    try {
      const response = await this.fetchWithRetry(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`
        },
        body: JSON.stringify({
          model: this.modelName,
          messages,
          response_format: { type: 'json_object' },
          stream: false,
          ...(this.provider === 'openai' ? {} : { temperature: 0 }),
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`${this.provider} API error: ${response.statusText} - ${errorText}`);
      }

      const data = await response.json();
      const raw = (data.choices?.[0]?.message?.content || '').trim();
      void this.aiUsageService.recordUsage({
        circularId: null,
        provider: this.provider,
        modelName: this.modelName,
        operation: 'detect_amendment',
        promptTokens: data.usage?.prompt_tokens,
        completionTokens: data.usage?.completion_tokens,
        totalTokens: data.usage?.total_tokens,
        inputChars: Math.min(text?.length || 0, 4000),
        outputChars: raw.length,
      });

      // Extract JSON from response
      const firstBrace = raw.indexOf('{');
      const lastBrace = raw.lastIndexOf('}');
      const jsonStr = firstBrace !== -1 && lastBrace > firstBrace
        ? raw.substring(firstBrace, lastBrace + 1)
        : raw;

      const parsed = JSON.parse(jsonStr);
      const extractStr = (val: any) => {
        if (!val || val === 'null' || val === 'None' || val === 'N/A') return undefined;
        return String(val).trim();
      };
      return {
        isAmendment: !!parsed.isAmendment,
        originalReferences: Array.isArray(parsed.originalReferences) ? parsed.originalReferences : [],
        notes: extractStr(parsed.notes),
      };
    } catch (err) {
      this.logger.error('Failed to detect amendment', err);
      return { isAmendment: false };
    }
  }

  // ─── Embeddings (nomic-embed-text) ──────────────────────────────────────────

  /**
   * Generates a 768-dim embedding vector using nomic-embed-text.
   * Uses Ollama's /api/embed endpoint (v0.1.26+).
   */
  async generateEmbedding(text: string): Promise<number[]> {
    try {
      const response = await this.fetchWithRetry(`${this.ollamaUrl}/api/embed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: this.embedModelName,
          input: text,
        }),
      });

      if (!response.ok) {
        throw new Error(`Embedding API error: ${response.statusText}`);
      }

      const data = await response.json();
      // /api/embed returns { embeddings: [[...]] }
      const vec = data.embeddings?.[0] ?? data.embedding;
      if (!vec || !Array.isArray(vec)) throw new Error('Empty embedding returned');
      return vec;
    } catch (err) {
      this.logger.error('Embedding generation failed', err);
      throw err;
    }
  }

  // ─── RAG Chat (nomic-embed-text + Qwen3) ────────────────────────────────────

  /**
   * Full RAG pipeline:
   * 1. Embed the question with nomic-embed-text
   * 2. Vector-search top-K relevant tasks via pgvector cosine distance
   * 3. Fetch circular metadata
   * 4. Ask Qwen3 with focused context → return clean answer
   */
  async chatWithCircular(circularId: number, question: string): Promise<{ thoughts: string; response: string; provider: string; model: string }> {
    // ── Step 1: Embed the question ──────────────────────────────────────────
    let questionEmbedding: number[];
    let useVectorSearch = true;

    try {
      questionEmbedding = await this.generateEmbedding(question);
    } catch (err) {
      this.logger.warn('Embedding failed, falling back to full task context');
      useVectorSearch = false;
    }

    // ── Step 2: Retrieve relevant tasks ────────────────────────────────────
    let contextTasks: string[] = [];

    if (useVectorSearch) {
      try {
        const vectorStr = '[' + questionEmbedding!.join(',') + ']';
        // Use cosine distance — fetch top 8 tasks with stored embeddings
        // Fall back to non-vector rows if embedding column is null
        const vectorResult = await this.db.query(
          `SELECT description,
                  1 - (embedding <=> $1::vector) AS similarity
           FROM compliance_task
           WHERE circular_id = $2
             AND is_discarded = FALSE
             AND embedding IS NOT NULL
           ORDER BY embedding <=> $1::vector
           LIMIT 8`,
          [vectorStr, circularId],
        );

        if (vectorResult.rows.length > 0) {
          // Only keep tasks above similarity threshold (>0.3) for quality
          contextTasks = vectorResult.rows
            .filter((r: any) => r.similarity > 0.3)
            .map((r: any) => r.description);

          // If filtering removed everything, keep top 5 regardless
          if (contextTasks.length === 0) {
            contextTasks = vectorResult.rows.slice(0, 5).map((r: any) => r.description);
          }
        }
      } catch (err) {
        this.logger.warn('Vector search failed, using full task list');
        useVectorSearch = false;
      }
    }

    // If vector search unavailable or no embedded tasks, use all tasks (up to 30)
    if (!useVectorSearch || contextTasks.length === 0) {
      const fallback = await this.db.query(
        `SELECT description FROM compliance_task
         WHERE circular_id = $1 AND is_discarded = FALSE
         ORDER BY id LIMIT 30`,
        [circularId],
      );
      contextTasks = fallback.rows.map((r: any) => r.description);
    }

    // ── Step 3: Fetch circular metadata ────────────────────────────────────
    const circularResult = await this.db.query(
      `SELECT c.title, c.description, c.published_date, c.priority, c.reference_no, c.pdf_url,
              a.name AS authority_name
       FROM circular c
       LEFT JOIN authority a ON c.authority_id = a.id
       WHERE c.id = $1`,
      [circularId],
    );
    const circ = circularResult.rows[0];
    const circularInfo = circ
      ? [
          `Title: ${circ.title}`,
          circ.reference_no ? `Reference No: ${circ.reference_no}` : '',
          `Authority: ${circ.authority_name ?? 'N/A'}`,
          `Date: ${circ.published_date}`,
          circ.priority ? `Priority: ${circ.priority}` : '',
          circ.description ? `Summary: ${circ.description}` : '',
        ]
          .filter(Boolean)
          .join('\n')
      : '';

    // ── Step 3b: Always extract PDF text (not only when tasks are empty) ───
    let pdfText = '';
    try {
      let fileUrl: string | null = null;
      const fileResult = await this.db.query(
        'SELECT file_url FROM circular_file WHERE circular_id = $1 ORDER BY id ASC LIMIT 1',
        [circularId],
      );
      if (fileResult.rows.length > 0 && fileResult.rows[0].file_url) {
        fileUrl = fileResult.rows[0].file_url;
      } else if (circ?.pdf_url) {
        fileUrl = circ.pdf_url;
      }

      if (fileUrl) {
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
          const pdfResp = await fetch(fileUrl);
          if (pdfResp.ok) {
            const arr = await pdfResp.arrayBuffer();
            buffer = Buffer.from(arr);
          }
        }

        if (buffer) {
          const extracted = await this.pdfService.extractText(buffer);
          if (extracted && extracted.trim().length > 0) {
            pdfText = extracted.length > 14000
              ? extracted.substring(0, 14000) + '\n... [TRUNCATED]'
              : extracted;
          }
        }
      }
    } catch (err) {
      this.logger.warn(`Failed to extract raw PDF text for circular #${circularId}`, err);
    }

    const contextSections: string[] = [];
    if (pdfText) {
      contextSections.push(`CIRCULAR PDF TEXT:\n${pdfText}`);
    }
    if (contextTasks.length > 0) {
      contextSections.push(
        `EXTRACTED COMPLIANCE TASKS:\n${contextTasks.map((t, i) => `${i + 1}. ${t}`).join('\n')}`,
      );
    }
    const contextBlock =
      contextSections.length > 0
        ? contextSections.join('\n\n')
        : 'No compliance tasks or PDF text could be retrieved for this circular.';

    // ── Step 4: Ask configured AI model ────────────────────────────────────
    const messages = [
      {
        role: 'system',
        content: `You are a precise Compliance Assistant for Indian co-operative banks (UCBs, DCCBs, credit societies). You help compliance officers understand regulatory circulars.

CIRCULAR DETAILS:
${circularInfo}

${contextBlock}

Instructions:
- Answer strictly using the Circular Details, PDF Text, and Extracted Tasks provided above.
- Do NOT say you cannot read PDFs — the extracted PDF text is already provided above when available.
- Cite specific clause/paragraph references when present in the text.
- If a specific rule, deadline, penalty, or external website check is not in the provided text, clearly state that it is not present in this circular's text.
- Do not fabricate deadlines, amounts, or rules that are not stated.`
      },
      {
        role: 'user',
        content: question
      }
    ];

    const response = await this.fetchWithRetry(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.apiKey}`
      },
      body: JSON.stringify({
        model: this.modelName,
        messages,
        stream: false,
        ...(this.provider === 'openai'
          ? { max_completion_tokens: 1500 }
          : { temperature: 0.2, max_tokens: 1500, top_p: 0.9 }),
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`${this.provider} Chat API error: ${response.statusText} - ${errorText}`);
    }

    const data = await response.json();
    const raw = (data.choices?.[0]?.message?.content || '') as string;
    void this.aiUsageService.recordUsage({
      provider: this.provider,
      modelName: this.modelName,
      operation: 'circular_chat',
      promptTokens: data.usage?.prompt_tokens,
      completionTokens: data.usage?.completion_tokens,
      totalTokens: data.usage?.total_tokens,
      outputChars: raw.length,
    });

    // Extract <think>...</think> as separate thoughts, clean the answer
    const thinkMatch = raw.match(/<think>([\s\S]*?)<\/think>/i);
    const thoughts = thinkMatch ? thinkMatch[1].trim() : '';
    const answer = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

    return { thoughts, response: answer, provider: this.provider, model: this.modelName };
  }

  // ─── Amendment Detection (nomic-embed-text + Qwen3) ─────────────────────────

  async detectAndFlagAmendments(newTaskDescription: string, newEmbedding: number[]): Promise<number[]> {
    try {
      const vectorStr = '[' + newEmbedding.join(',') + ']';

      // Find top 3 similar non-discarded tasks
      const result = await this.db.query(
        `SELECT id, description,
                1 - (embedding <=> $1::vector) AS similarity
         FROM compliance_task
         WHERE is_discarded = FALSE
           AND embedding IS NOT NULL
         ORDER BY embedding <=> $1::vector
         LIMIT 3`,
        [vectorStr],
      );

      const discardedIds: number[] = [];

      for (const oldTask of result.rows) {
        // Only check tasks that are genuinely similar (>0.82 cosine similarity)
        if (oldTask.similarity < 0.82) continue;

        const messages = [
          {
            role: 'system',
            content: 'You are a compliance analyst comparing two compliance tasks.'
          },
          {
            role: 'user',
            content: `OLD TASK: "${oldTask.description}"
NEW TASK: "${newTaskDescription}"

Does the NEW TASK completely amend, supersede, or replace the OLD TASK?
Reply with only one word: YES or NO.`
          }
        ];

        const response = await this.fetchWithRetry(`${this.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${this.apiKey}`
          },
          body: JSON.stringify({
            model: this.modelName,
            messages,
            stream: false,
            ...(this.provider === 'openai'
              ? { max_completion_tokens: 5 }
              : { temperature: 0, max_tokens: 5 }),
          }),
        });
        
        if (response.ok) {
          const data = await response.json();
          const answer = this.stripThinkTags(data.choices?.[0]?.message?.content || '').trim().toUpperCase();
          if (answer.startsWith('YES')) {
            this.logger.log(`Task ${oldTask.id} (similarity: ${oldTask.similarity.toFixed(3)}) superseded. Flagging for discard.`);
            discardedIds.push(oldTask.id);
          }
        }
      }

      return discardedIds;
    } catch (error) {
      this.logger.error('Failed to detect amendments', error);
      return [];
    }
  }

  // ─── Helpers ────────────────────────────────────────────────────────────────

  /** Remove Qwen3 <think>...</think> reasoning blocks from output */
  private stripThinkTags(text: string): string {
    return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  }

  async extractMetadata(text: string): Promise<{ reference_no: string | null; title: string | null; published_date: string | null }> {
    const messages = [
      {
        role: 'system',
        content: `You are a compliance analyst. Read the following regulatory circular text and extract key metadata.
Return ONLY a valid JSON object matching this exact schema:
{
  "reference_no": "string (the official reference number, e.g. RBI/2023-24/123 or DOR.ACC.REC.102) or null",
  "title": "string (the official clean title/subject of the circular, e.g. Information Technology Governance in Banks) or null",
  "published_date": "string (YYYY-MM-DD format, e.g. 2025-12-15) or null"
}
No explanation, no markdown, no extra text. Only the JSON object.`,
      },
      {
        role: 'user',
        content: `Circular Text:\n${text.substring(0, 12000)}\n\nJSON:`,
      },
    ];

    try {
      const response = await this.fetchWithRetry(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`
        },
        body: JSON.stringify({
          model: this.modelName,
          messages,
          response_format: { type: 'json_object' },
          ...(this.provider === 'openai' ? {} : { temperature: 0.1 }),
        }),
      });

      if (!response.ok) {
        throw new Error(`AI API error: ${response.statusText}`);
      }

      const resJson = await response.json();
      const content = this.stripThinkTags(resJson.choices?.[0]?.message?.content || '{}');
      const parsed = JSON.parse(content);
      return {
        reference_no: parsed.reference_no || parsed.referenceNo || null,
        title: parsed.title || null,
        published_date: parsed.published_date || parsed.publishedDate || null,
      };
    } catch (err) {
      this.logger.error('[AiService] Failed to extract metadata', err);
      return { reference_no: null, title: null, published_date: null };
    }
  }

  async compareCirculars(oldCircularId: number, revisedText: string, requestBaseUrl?: string): Promise<{ thoughts: string; response: string }> {
    // 1. Fetch old circular details
    const circularResult = await this.db.query(
      `SELECT c.title, c.description, c.published_date, c.priority,
              a.name AS authority_name, c.reference_no
       FROM circular c
       LEFT JOIN authority a ON c.authority_id = a.id
       WHERE c.id = $1`,
      [oldCircularId],
    );
    const circ = circularResult.rows[0];
    if (!circ) {
      throw new Error(`Reference circular ${oldCircularId} not found`);
    }

    // 2. Fetch old circular tasks
    const tasksResult = await this.db.query(
      `SELECT description FROM compliance_task
       WHERE circular_id = $1 AND is_discarded = FALSE
       ORDER BY id`,
      [oldCircularId],
    );
    const oldTasks = tasksResult.rows.map((r: any) => r.description);

    // 3. Try to fetch old circular raw text on the fly
    let oldPdfText = '';
    try {
      const fileResult = await this.db.query(
        'SELECT file_url FROM circular_file WHERE circular_id = $1 LIMIT 1',
        [oldCircularId],
      );
      if (fileResult.rows.length > 0) {
        const fileUrl = fileResult.rows[0].file_url;
        try {
          const buffer = await this.getCircularPdfBuffer(fileUrl, requestBaseUrl);
          oldPdfText = await this.pdfService.extractText(buffer);
          if (oldPdfText.length > 25000) {
            oldPdfText = oldPdfText.substring(0, 25000) + '\n... [TRUNCATED]';
          }
        } catch (err) {
          this.logger.warn(`Failed to read/download old circular PDF for comparison: ${fileUrl}`, err);
        }
      }
    } catch (err) {
      this.logger.warn('Failed to query old circular file details for comparison', err);
    }

    const circularInfo = [
      `Title: ${circ.title}`,
      `Authority: ${circ.authority_name ?? 'N/A'}`,
      `Reference No: ${circ.reference_no ?? 'N/A'}`,
      `Date: ${circ.published_date}`,
      circ.description ? `Summary: ${circ.description}` : '',
    ]
      .filter(Boolean)
      .join('\n');

    const oldTasksBlock = oldTasks.length > 0
      ? oldTasks.map((t, i) => `${i + 1}. ${t}`).join('\n')
      : 'No tasks extracted.';

    const systemPrompt = `You are a professional regulatory compliance auditor.
Your job is to compare an OLD regulatory circular with a REVISED regulatory circular and identify ONLY compliance-impacting changes.

OLD CIRCULAR DETAILS:
${circularInfo}

OLD CIRCULAR EXTRACTED COMPLIANCE TASKS:
${oldTasksBlock}

OLD CIRCULAR PDF TEXT EXCERPT (Use for validation):
${oldPdfText || 'Not available'}

REVISED CIRCULAR TEXT:
${revisedText.substring(0, 25000)}

INSTRUCTIONS:
1. Conduct a rigorous comparison between the old circular and the revised text.
2. Focus ONLY on changes that affect compliance (obligations, deadlines, penalties, audit areas, reporting requirements, or entity applicability).
3. Do NOT mention editorial changes, formatting changes, or non-substantive text rewrites.
4. Structure the comparison report professionally in Markdown using clear headers, bullet points, and a comparison table:
   - **Executive Summary**: A concise summary of the key changes.
   - **Compliance Changes Table**: Compare Old vs Revised requirements (Columns: Area, Old Requirement, Revised Requirement, Impact Severity).
   - **New Obligations**: Any newly added tasks or rules.
   - **Removed/Relaxed Obligations**: Any rules or tasks from the old circular that have been deleted or relaxed.
   - **Deadline or Penalty Changes**: Specific changes to timelines or penalty amounts.
5. If there are no compliance-impacting changes, explicitly state that. Do not invent differences.`;

    const messages = [
      {
        role: 'system',
        content: systemPrompt
      },
      {
        role: 'user',
        content: 'Identify and report the compliance-impacting differences between the old and revised circulars.'
      }
    ];

    const response = await this.fetchWithRetry(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${this.apiKey}`
      },
      body: JSON.stringify({
        model: this.modelName,
        messages,
        stream: false,
        ...(this.provider === 'openai'
          ? { max_completion_tokens: 1500 }
          : { temperature: 0.2, max_tokens: 1500, top_p: 0.9 }),
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`${this.provider} Compare API error: ${response.statusText} - ${errorText}`);
    }

    const data = await response.json();
    const raw = (data.choices?.[0]?.message?.content || '') as string;
    void this.aiUsageService.recordUsage({
      provider: this.provider,
      modelName: this.modelName,
      operation: 'compare_circulars',
      promptTokens: data.usage?.prompt_tokens,
      completionTokens: data.usage?.completion_tokens,
      totalTokens: data.usage?.total_tokens,
      outputChars: raw.length,
    });

    const thinkMatch = raw.match(/<think>([\s\S]*?)<\/think>/i);
    const thoughts = thinkMatch ? thinkMatch[1].trim() : '';
    const answer = raw.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();

    return { thoughts, response: answer };
  }

  private async getCircularPdfBuffer(fileUrl: string, requestBaseUrl?: string): Promise<Buffer> {
    let cleanPath = fileUrl;
    if (fileUrl.startsWith('http')) {
      cleanPath = new URL(fileUrl).pathname;
    }
    cleanPath = cleanPath.replace(/^\/+/, '');
    const absolutePath = path.join(process.cwd(), cleanPath);

    if (fs.existsSync(absolutePath)) {
      return fs.readFileSync(absolutePath);
    }

    // Fallback: If not found locally, see if we can fetch it over HTTP
    let downloadUrl = '';
    if (fileUrl.startsWith('http')) {
      downloadUrl = fileUrl;
    } else {
      const downloadBase = this.configService.get('FILE_DOWNLOAD_BASE_URL');
      if (downloadBase) {
        downloadUrl = downloadBase.replace(/\/+$/, '') + '/' + fileUrl.replace(/^\/+/, '');
      }
    }

    if (downloadUrl) {
      this.logger.log(`Circular PDF not found locally at ${absolutePath}. Attempting to fetch remote PDF: ${downloadUrl}`);
      const response = await fetch(downloadUrl);
      if (!response.ok) {
        throw new Error(`Failed to fetch remote PDF: ${downloadUrl} (Status: ${response.status})`);
      }
      const arrayBuffer = await response.arrayBuffer();
      return Buffer.from(arrayBuffer);
    }

    throw new Error(`PDF file does not exist locally and no remote download base is configured: ${fileUrl}`);
  }

  async getCircularText(circularId: number, requestBaseUrl?: string): Promise<string> {
    const fileResult = await this.db.query(
      `SELECT file_url FROM circular_file WHERE circular_id = $1 LIMIT 1`,
      [circularId],
    );
    if (fileResult.rows.length === 0) {
      throw new Error(`No PDF file registered for circular ID ${circularId}`);
    }
    const fileUrl = fileResult.rows[0].file_url;
    const buffer = await this.getCircularPdfBuffer(fileUrl, requestBaseUrl);
    return this.pdfService.extractText(buffer);
  }

  async extractTasksFromChatText(text: string): Promise<string[]> {
    const messages = [
      {
        role: 'system',
        content: `You are a compliance assistant. Extract all actionable compliance tasks, audit checks, or obligations from the user's text.
Return ONLY a valid JSON object matching this schema:
{
  "tasks": ["Task 1 description", "Task 2 description", ...]
}
Ensure each task description is clear, concise, and complete.
No markdown, no explanation. Only the JSON object.`,
      },
      {
        role: 'user',
        content: `Text:\n${text}`,
      },
    ];

    try {
      const response = await this.fetchWithRetry(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`
        },
        body: JSON.stringify({
          model: this.modelName,
          messages,
          response_format: { type: 'json_object' },
          stream: false,
          ...(this.provider === 'openai' ? {} : { temperature: 0 }),
        }),
      });

      if (!response.ok) {
        throw new Error(`AI completion error: ${response.statusText}`);
      }

      const data = await response.json();
      const raw = (data.choices?.[0]?.message?.content || '').trim();
      void this.aiUsageService.recordUsage({
        circularId: null,
        provider: this.provider,
        modelName: this.modelName,
        operation: 'chat_task_extraction',
        promptTokens: data.usage?.prompt_tokens,
        completionTokens: data.usage?.completion_tokens,
        totalTokens: data.usage?.total_tokens,
        outputChars: raw.length,
      });
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed.tasks) ? parsed.tasks : [];
    } catch (err) {
      this.logger.error('Failed to extract tasks from chat text via AI', err);
      return this.fallbackParseText(text);
    }
  }

  private fallbackParseText(text: string): string[] {
    const tasks: string[] = [];
    const lines = text.split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('-') || trimmed.startsWith('*') || /^\d+\./.test(trimmed)) {
        const cleaned = trimmed.replace(/^[-*\d.]+\s*/, '').trim();
        if (cleaned.length > 10) {
          tasks.push(cleaned);
        }
      }
    }
    return tasks;
  }

  async compareStoredCirculars(oldCircularId: number, targetCircularId: number, requestBaseUrl?: string): Promise<{ thoughts: string; response: string }> {
    const targetText = await this.getCircularText(targetCircularId, requestBaseUrl);
    return this.compareCirculars(oldCircularId, targetText, requestBaseUrl);
  }
}
