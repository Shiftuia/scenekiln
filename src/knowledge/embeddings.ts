import { config } from "../config.js";
import { openRouterClient } from "../openrouter/client.js";

export const EMBED_DIM = 1024;
export const QUERY_PREFIX =
  "Instruct: Find campaign notes or transcript passages of a D&D campaign that answer the game master's question\nQuery: ";

/**
 * Normalizes vector to the first `dim` dimensions using L2 norm.
 * (qwen/qwen3-embedding-8b is Matryoshka-trained, so truncating and re-normalizing is valid).
 */
export function normalizeL2(v: number[], dim = EMBED_DIM): Float32Array {
  const a = Float32Array.from(v.slice(0, dim));
  const n = Math.hypot(...a);
  return a.map((x) => x / (n || 1));
}

/** Formats vector as string for PostgreSQL pgvector input: '[0.1,0.2,...]'. */
export function vectorToSql(v: Float32Array | number[]): string {
  return `[${Array.from(v).join(",")}]`;
}

export interface EmbedResult {
  vectors: Float32Array[];
  costUsd: number | null;
  model: string;
  totalTokens?: number;
}

export interface EmbeddingProvider {
  embed(texts: string[], isQuery?: boolean): Promise<EmbedResult>;
}

export interface OpenRouterEmbedOptions {
  apiKey?: string;
  model?: string;
  batchSize?: number;
}

interface OpenRouterEmbedResponse {
  data?: Array<{ embedding: number[]; index: number }>;
  usage?: { prompt_tokens?: number; total_tokens?: number; cost?: number };
  model?: string;
}

export class OpenRouterEmbeddingProvider implements EmbeddingProvider {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly batchSize: number;

  constructor(options: OpenRouterEmbedOptions = {}) {
    this.apiKey = options.apiKey ?? config.openrouterApiKey;
    this.model = options.model ?? config.knowledgeEmbedModel;
    this.batchSize = options.batchSize ?? 32;
  }

  async embed(texts: string[], isQuery = false): Promise<EmbedResult> {
    if (texts.length === 0) {
      return { vectors: [], costUsd: 0, model: this.model };
    }

    const inputTexts = isQuery
      ? texts.map((t) => (t.startsWith("Instruct:") ? t : `${QUERY_PREFIX}${t}`))
      : texts;

    const allVectors: Float32Array[] = [];
    let totalCost: number | null = null;
    let totalTokens = 0;

    for (let i = 0; i < inputTexts.length; i += this.batchSize) {
      const batch = inputTexts.slice(i, i + this.batchSize);
      const res = (await openRouterClient.createEmbeddings(this.apiKey, {
        model: this.model,
        input: batch,
        encoding_format: "float",
      })) as OpenRouterEmbedResponse;

      const items = res.data ?? [];
      items.sort((a, b) => a.index - b.index);

      for (const item of items) {
        allVectors.push(normalizeL2(item.embedding, EMBED_DIM));
      }

      if (res.usage?.cost !== undefined) {
        totalCost = (totalCost ?? 0) + Number(res.usage.cost);
      }
      if (res.usage?.total_tokens !== undefined) {
        totalTokens += res.usage.total_tokens;
      }
    }

    return {
      vectors: allVectors,
      costUsd: totalCost,
      model: this.model,
      totalTokens,
    };
  }
}
