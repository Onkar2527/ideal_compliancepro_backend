import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DatabaseService } from '../database/database.service';

export interface ModelPricing {
  provider: string;
  model: string;
  inputPer1M: number;
  outputPer1M: number;
  notes?: string;
}

export const AI_MODEL_PRICING: ModelPricing[] = [
  { provider: 'openai', model: 'gpt-4o-mini', inputPer1M: 0.15, outputPer1M: 0.60, notes: 'Default OpenAI fast model' },
  { provider: 'openai', model: 'gpt-4o', inputPer1M: 2.50, outputPer1M: 10.00, notes: 'OpenAI flagship model' },
  { provider: 'openai', model: 'gpt-4.1-mini', inputPer1M: 0.40, outputPer1M: 1.60, notes: 'OpenAI 4.1 Mini' },
  { provider: 'openai', model: 'gpt-4.1', inputPer1M: 2.00, outputPer1M: 8.00, notes: 'OpenAI 4.1' },
  { provider: 'openai', model: 'gpt-3.5-turbo', inputPer1M: 0.50, outputPer1M: 1.50, notes: 'Legacy OpenAI model' },
  { provider: 'openai', model: 'text-embedding-3-small', inputPer1M: 0.02, outputPer1M: 0.00, notes: 'Embedding model' },
  { provider: 'groq', model: 'llama-3.1-8b-instant', inputPer1M: 0.05, outputPer1M: 0.08, notes: 'Groq fast Llama 3.1' },
  { provider: 'groq', model: 'llama-3.3-70b-versatile', inputPer1M: 0.59, outputPer1M: 0.79, notes: 'Groq Llama 3.3 70B' },
  { provider: 'ollama', model: 'llama3', inputPer1M: 0, outputPer1M: 0, notes: 'Self-hosted (local)' },
  { provider: 'ollama', model: 'nomic-embed-text', inputPer1M: 0, outputPer1M: 0, notes: 'Self-hosted embedding' },
];

@Injectable()
export class AiUsageService {
  private readonly logger = new Logger(AiUsageService.name);
  private tableEnsured = false;

  constructor(
    private readonly db: DatabaseService,
    private readonly configService: ConfigService,
  ) {}

  getUsdToInrRate(): number {
    const raw = Number(this.configService.get<string>('USD_TO_INR_RATE', '84.5'));
    return Number.isFinite(raw) && raw > 0 ? raw : 84.5;
  }

  getActiveConfig() {
    const provider = String(this.configService.get('AI_PROVIDER', 'ollama')).toLowerCase();
    const modelName = String(
      this.configService.get(
        'AI_MODEL',
        provider === 'openai' ? 'gpt-4o-mini' : provider === 'groq' ? 'llama-3.1-8b-instant' : 'llama3',
      ),
    );
    const embedModelName = String(this.configService.get('OLLAMA_EMBED_MODEL', 'nomic-embed-text'));
    const pricing = this.getPricingForModel(provider, modelName);
    return {
      provider,
      modelName,
      embedModelName,
      usdToInrRate: this.getUsdToInrRate(),
      pricing,
    };
  }

  getPricingForModel(provider: string, modelName: string): ModelPricing {
    const p = String(provider || '').toLowerCase();
    const m = String(modelName || '').toLowerCase();

    if (p === 'ollama') {
      return { provider: 'ollama', model: modelName, inputPer1M: 0, outputPer1M: 0, notes: 'Self-hosted (local)' };
    }

    const exact = AI_MODEL_PRICING.find(
      (item) => item.model.toLowerCase() === m,
    );
    if (exact) return exact;

    const partial = AI_MODEL_PRICING.find(
      (item) => m.includes(item.model.toLowerCase()) || item.model.toLowerCase().includes(m),
    );
    if (partial) return { ...partial, model: modelName };

    // Safe fallback pricing for unknown paid models
    return {
      provider: p || 'unknown',
      model: modelName,
      inputPer1M: p === 'groq' ? 0.2 : 0.5,
      outputPer1M: p === 'groq' ? 0.3 : 1.5,
      notes: 'Default estimated rate',
    };
  }

  calculateCost(provider: string, modelName: string, promptTokens: number, completionTokens: number) {
    const pricing = this.getPricingForModel(provider, modelName);
    const usd =
      (Math.max(0, promptTokens) / 1_000_000) * pricing.inputPer1M +
      (Math.max(0, completionTokens) / 1_000_000) * pricing.outputPer1M;
    const inr = usd * this.getUsdToInrRate();
    return {
      costUsd: Number(usd.toFixed(6)),
      costInr: Number(inr.toFixed(4)),
      pricing,
    };
  }

  async ensureTable(): Promise<void> {
    if (this.tableEnsured) return;
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS ai_usage_log (
        id SERIAL PRIMARY KEY,
        circular_id INTEGER NULL,
        provider VARCHAR(50) NOT NULL,
        model_name VARCHAR(120) NOT NULL,
        operation VARCHAR(100) NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        estimated_cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
        estimated_cost_inr NUMERIC(12, 4) NOT NULL DEFAULT 0,
        is_estimated BOOLEAN NOT NULL DEFAULT false,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
      );
    `);
    this.tableEnsured = true;
  }

  async recordUsage(params: {
    circularId?: number | null;
    provider: string;
    modelName: string;
    operation: string;
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    inputChars?: number;
    outputChars?: number;
  }): Promise<void> {
    try {
      await this.ensureTable();

      let promptTokens = Number(params.promptTokens || 0);
      let completionTokens = Number(params.completionTokens || 0);
      let isEstimated = false;

      if (promptTokens === 0 && completionTokens === 0 && ((params.inputChars || 0) > 0 || (params.outputChars || 0) > 0)) {
        promptTokens = Math.ceil((params.inputChars || 0) / 4);
        completionTokens = Math.ceil((params.outputChars || 0) / 4);
        isEstimated = true;
      }

      const totalTokens = Number(params.totalTokens || 0) || promptTokens + completionTokens;
      const { costUsd, costInr } = this.calculateCost(
        params.provider,
        params.modelName,
        promptTokens,
        completionTokens,
      );

      await this.db.query(
        `INSERT INTO ai_usage_log
          (circular_id, provider, model_name, operation, prompt_tokens, completion_tokens, total_tokens, estimated_cost_usd, estimated_cost_inr, is_estimated)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          params.circularId ? Number(params.circularId) : null,
          String(params.provider || 'unknown').toLowerCase(),
          String(params.modelName || 'unknown'),
          String(params.operation || 'completion'),
          promptTokens,
          completionTokens,
          totalTokens,
          costUsd,
          costInr,
          isEstimated,
        ],
      );
    } catch (err) {
      this.logger.warn(`Failed to record AI usage log: ${(err as Error)?.message}`);
    }
  }

  async getUsageSummary(filters: {
    startDate?: string;
    endDate?: string;
    provider?: string;
    model?: string;
    operation?: string;
  }) {
    await this.ensureTable();

    const conditions: string[] = [];
    const args: any[] = [];

    if (filters.startDate) {
      args.push(`${filters.startDate}T00:00:00Z`);
      conditions.push(`l.created_at >= $${args.length}`);
    }
    if (filters.endDate) {
      args.push(`${filters.endDate}T23:59:59Z`);
      conditions.push(`l.created_at <= $${args.length}`);
    }
    if (filters.provider && filters.provider !== 'all') {
      args.push(filters.provider.toLowerCase());
      conditions.push(`LOWER(l.provider) = $${args.length}`);
    }
    if (filters.model && filters.model !== 'all') {
      args.push(filters.model.toLowerCase());
      conditions.push(`LOWER(l.model_name) = $${args.length}`);
    }
    if (filters.operation && filters.operation !== 'all') {
      args.push(filters.operation.toLowerCase());
      conditions.push(`LOWER(l.operation) = $${args.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const [totalsRes, byModelRes, byOpRes, logsRes, historicalRes, distinctModelsRes, distinctOpsRes] = await Promise.all([
      this.db.query(
        `SELECT
          COUNT(*)::int AS total_requests,
          COALESCE(SUM(l.prompt_tokens), 0)::bigint AS prompt_tokens,
          COALESCE(SUM(l.completion_tokens), 0)::bigint AS completion_tokens,
          COALESCE(SUM(l.total_tokens), 0)::bigint AS total_tokens,
          COALESCE(SUM(l.estimated_cost_usd), 0)::numeric AS total_cost_usd,
          COALESCE(SUM(l.estimated_cost_inr), 0)::numeric AS total_cost_inr
         FROM ai_usage_log l
         ${whereClause}`,
        args,
      ),
      this.db.query(
        `SELECT
          l.provider,
          l.model_name,
          COUNT(*)::int AS requests,
          COALESCE(SUM(l.prompt_tokens), 0)::bigint AS prompt_tokens,
          COALESCE(SUM(l.completion_tokens), 0)::bigint AS completion_tokens,
          COALESCE(SUM(l.total_tokens), 0)::bigint AS total_tokens,
          COALESCE(SUM(l.estimated_cost_usd), 0)::numeric AS cost_usd,
          COALESCE(SUM(l.estimated_cost_inr), 0)::numeric AS cost_inr
         FROM ai_usage_log l
         ${whereClause}
         GROUP BY l.provider, l.model_name
         ORDER BY cost_usd DESC, requests DESC`,
        args,
      ),
      this.db.query(
        `SELECT
          l.operation,
          COUNT(*)::int AS requests,
          COALESCE(SUM(l.prompt_tokens), 0)::bigint AS prompt_tokens,
          COALESCE(SUM(l.completion_tokens), 0)::bigint AS completion_tokens,
          COALESCE(SUM(l.total_tokens), 0)::bigint AS total_tokens,
          COALESCE(SUM(l.estimated_cost_usd), 0)::numeric AS cost_usd,
          COALESCE(SUM(l.estimated_cost_inr), 0)::numeric AS cost_inr
         FROM ai_usage_log l
         ${whereClause}
         GROUP BY l.operation
         ORDER BY total_tokens DESC`,
        args,
      ),
      this.db.query(
        `SELECT
          l.id,
          l.circular_id,
          c.reference_no AS circular_ref,
          c.title AS circular_title,
          l.provider,
          l.model_name,
          l.operation,
          l.prompt_tokens,
          l.completion_tokens,
          l.total_tokens,
          l.estimated_cost_usd,
          l.estimated_cost_inr,
          l.is_estimated,
          l.created_at
         FROM ai_usage_log l
         LEFT JOIN circular c ON c.id = l.circular_id
         ${whereClause}
         ORDER BY l.created_at DESC
         LIMIT 500`,
        args,
      ),
      // Historical estimate from already-processed circulars & tasks in DB
      this.db.query(`
        SELECT
          (SELECT COUNT(*)::int FROM circular WHERE ai_processing_status = 'COMPLETED') AS processed_circulars,
          (SELECT COUNT(*)::int FROM compliance_task) AS ai_tasks
      `),
      // Dynamic distinct providers & models from live logs
      this.db.query(`
        SELECT DISTINCT LOWER(provider) AS provider, model_name
        FROM ai_usage_log
        WHERE provider IS NOT NULL AND model_name IS NOT NULL
        ORDER BY provider, model_name
      `),
      // Dynamic distinct operations from live logs
      this.db.query(`
        SELECT DISTINCT LOWER(operation) AS operation
        FROM ai_usage_log
        WHERE operation IS NOT NULL
        ORDER BY operation
      `),
    ]);

    const t = totalsRes.rows[0] || {};
    const totalRequests = Number(t.total_requests || 0);
    const totalTokens = Number(t.total_tokens || 0);
    const totalCostUsd = Number(t.total_cost_usd || 0);
    const totalCostInr = Number(t.total_cost_inr || 0);

    const activeConfig = this.getActiveConfig();

    // Build dynamic merged model catalog (pricing table + active env model + DB logged models)
    const dynamicModelMap = new Map<string, ModelPricing & { source: string }>();
    for (const p of AI_MODEL_PRICING) {
      dynamicModelMap.set(`${p.provider.toLowerCase()}__${p.model.toLowerCase()}`, { ...p, source: 'pricing' });
    }
    const activeKey = `${activeConfig.provider.toLowerCase()}__${activeConfig.modelName.toLowerCase()}`;
    if (!dynamicModelMap.has(activeKey)) {
      dynamicModelMap.set(activeKey, { ...activeConfig.pricing, source: 'active' });
    }
    for (const r of distinctModelsRes.rows) {
      const prov = String(r.provider || '').toLowerCase();
      const mod = String(r.model_name || '');
      const key = `${prov}__${mod.toLowerCase()}`;
      if (!dynamicModelMap.has(key)) {
        dynamicModelMap.set(key, { ...this.getPricingForModel(prov, mod), source: 'logged' });
      }
    }
    const availableModels = Array.from(dynamicModelMap.values());
    const providers = Array.from(new Set(availableModels.map((m) => m.provider.toLowerCase()))).sort();
    const operations = Array.from(
      new Set([
        'extract_tasks',
        'detect_amendment',
        'circular_chat',
        'compare_circulars',
        'chat_task_extraction',
        ...distinctOpsRes.rows.map((r: any) => String(r.operation || '').toLowerCase()).filter(Boolean),
      ]),
    );

    const processedCirculars = Number(historicalRes.rows[0]?.processed_circulars || 0);
    const aiTasks = Number(historicalRes.rows[0]?.ai_tasks || 0);
    const estHistPromptTokens = processedCirculars * 3500;
    const estHistCompletionTokens = processedCirculars * 450;

    // Recalculate historical baseline using selected filter provider/model (if chosen)
    const histProvider =
      filters.provider && filters.provider !== 'all' ? filters.provider.toLowerCase() : activeConfig.provider;
    const histModel =
      filters.model && filters.model !== 'all'
        ? filters.model
        : availableModels.find((m) => m.provider.toLowerCase() === histProvider)?.model || activeConfig.modelName;

    const histCost = this.calculateCost(
      histProvider,
      histModel,
      estHistPromptTokens,
      estHistCompletionTokens,
    );

    return {
      config: activeConfig,
      pricingTable: availableModels,
      providers,
      operations,
      totals: {
        totalRequests,
        promptTokens: Number(t.prompt_tokens || 0),
        completionTokens: Number(t.completion_tokens || 0),
        totalTokens,
        totalCostUsd: Number(totalCostUsd.toFixed(6)),
        totalCostInr: Number(totalCostInr.toFixed(4)),
        avgTokensPerRequest: totalRequests > 0 ? Math.round(totalTokens / totalRequests) : 0,
        avgCostPerRequestUsd: totalRequests > 0 ? Number((totalCostUsd / totalRequests).toFixed(6)) : 0,
        avgCostPerRequestInr: totalRequests > 0 ? Number((totalCostInr / totalRequests).toFixed(4)) : 0,
      },
      historicalEstimate: {
        provider: histProvider,
        modelName: histModel,
        processedCirculars,
        aiTasks,
        estimatedPromptTokens: estHistPromptTokens,
        estimatedCompletionTokens: estHistCompletionTokens,
        estimatedTotalTokens: estHistPromptTokens + estHistCompletionTokens,
        estimatedCostUsd: histCost.costUsd,
        estimatedCostInr: histCost.costInr,
        note: `Baseline estimate using ${histProvider.toUpperCase()} • ${histModel} (~3,500 input + ~450 output tokens per AI-processed circular).`,
      },
      byModel: byModelRes.rows.map((r: any) => ({
        provider: r.provider,
        modelName: r.model_name,
        requests: Number(r.requests || 0),
        promptTokens: Number(r.prompt_tokens || 0),
        completionTokens: Number(r.completion_tokens || 0),
        totalTokens: Number(r.total_tokens || 0),
        costUsd: Number(Number(r.cost_usd || 0).toFixed(6)),
        costInr: Number(Number(r.cost_inr || 0).toFixed(4)),
      })),
      byOperation: byOpRes.rows.map((r: any) => ({
        operation: r.operation,
        requests: Number(r.requests || 0),
        promptTokens: Number(r.prompt_tokens || 0),
        completionTokens: Number(r.completion_tokens || 0),
        totalTokens: Number(r.total_tokens || 0),
        costUsd: Number(Number(r.cost_usd || 0).toFixed(6)),
        costInr: Number(Number(r.cost_inr || 0).toFixed(4)),
      })),
      logs: logsRes.rows.map((r: any) => ({
        id: r.id,
        circularId: r.circular_id,
        circularRef: r.circular_ref || '-',
        circularTitle: r.circular_title || '-',
        provider: r.provider,
        modelName: r.model_name,
        operation: r.operation,
        promptTokens: Number(r.prompt_tokens || 0),
        completionTokens: Number(r.completion_tokens || 0),
        totalTokens: Number(r.total_tokens || 0),
        costUsd: Number(Number(r.estimated_cost_usd || 0).toFixed(6)),
        costInr: Number(Number(r.estimated_cost_inr || 0).toFixed(4)),
        isEstimated: Boolean(r.is_estimated),
        createdAt: r.created_at,
      })),
    };
  }
}
