import { AppError } from '../../middleware/errorHandler';
import { logger } from '../../utils/logger';
import { NetworkError, postJsonWithRetry, redactApiKey, type RetryOptions } from '../../utils/http-retry';

// OpenAI error body: { error: { message, type, code } }.
async function openAiError(res: Response, apiKey: string): Promise<{ detail: string; code: string | null }> {
  const text = await res.text().catch(() => '');
  try {
    const e = (JSON.parse(text) as { error?: { message?: string; type?: string; code?: string } }).error;
    if (e) return { detail: redactApiKey(String(e.message ?? text), apiKey).slice(0, 300), code: e.code ?? e.type ?? null };
  } catch { /* not JSON */ }
  return { detail: redactApiKey(text, apiKey).slice(0, 300), code: null };
}
import { EMBEDDING_COLUMN_DIMS } from '../embedding-dimensions';
import { EmbeddingQuotaExceededError, EmbeddingRateLimitedError, EmbeddingUnavailableError } from '../embedding-errors';
import type { EmbeddingProvider } from './embedding-provider.interface';

// OpenAI Embeddings API — POST /v1/embeddings.
// Request:  { model, input: string | string[], dimensions?, encoding_format? }
// Response: { object: 'list', data: [{ object: 'embedding', index, embedding: number[] }], model, usage }
// Documented limits: at most 2048 inputs and 300,000 tokens summed across all
// inputs per request, 8192 tokens per input; `dimensions` is supported by the
// text-embedding-3 models.
export const OPENAI_EMBEDDINGS_URL = 'https://api.openai.com/v1/embeddings';
// GET /v1/models/{model}: free (no tokens), checks the key and reachability.
export const OPENAI_MODELS_URL = 'https://api.openai.com/v1/models';
const PROBE_TIMEOUT_MS = 3_000;

// Well under the 2048-input / 300k-token request limits, so one oversized
// batch from the dataset pipeline is split here instead of rejected.
const MAX_INPUTS_PER_REQUEST = 256;
const MAX_CHARS_PER_REQUEST = 400_000; // ≈100k tokens even at 4 chars/token
const SINGLE_TIMEOUT_MS = 30_000;
const BATCH_TIMEOUT_MS = 120_000;

export interface OpenAiEmbeddingConfig {
  apiKey: string;
  model: string;
  dimensions: number;
  retry?: RetryOptions;
}

interface OpenAiEmbeddingResponse {
  data?: { index?: number; embedding?: unknown }[];
}

// Create the OpenAI embedding provider.
export function createOpenAiEmbeddingProvider(config: OpenAiEmbeddingConfig): EmbeddingProvider {
  const { apiKey, model, dimensions } = config;
  const maxRetries = config.retry?.maxRetries ?? 3;

  // Check that the provider has the settings it needs.
  const assertConfigured = (): void => {
    if (!apiKey) {
      throw new AppError('EMBEDDING_PROVIDER=openai requires OPENAI_API_KEY to be set in your .env.', 500);
    }
    if (dimensions !== EMBEDDING_COLUMN_DIMS) {
      throw new AppError(
        `EMBEDDING_DIMENSIONS=${dimensions} does not match the database vector column (${EMBEDDING_COLUMN_DIMS}). ` +
        `Use ${EMBEDDING_COLUMN_DIMS}; a different width needs a schema migration and a full re-embed.`, 500);
    }
  };

  // OpenAI answers 429 both for "slow down" (rate_limit_exceeded) and for
  // "out of credit" (insufficient_quota). Only the first goes away by waiting.
  const fail = (status: number, detail: string, code: string | null): Error => {
    if (status === 429 && (code === 'insufficient_quota' || /exceeded your current quota/i.test(detail))) {
      return new EmbeddingQuotaExceededError(`OpenAI embeddings quota exhausted (429 insufficient_quota) — raise the quota or billing limit: ${detail}`);
    }
    if (status === 429) {
      return new EmbeddingRateLimitedError(`OpenAI embeddings rate limit (429) persisted after ${maxRetries} retries: ${detail}`);
    }
    if (status === 502 || status === 503 || status === 504) {
      return new EmbeddingUnavailableError(`OpenAI embeddings unavailable (${status}) after ${maxRetries} retries: ${detail}`);
    }
    if (status === 401 || status === 403) {
      return new Error(`OpenAI rejected the API key (${status}) — check OPENAI_API_KEY: ${detail}`);
    }
    return new Error(`OpenAI embeddings error ${status}: ${detail}`);
  };

  // One request: returns one vector per input, in input order.
  const request = async (inputs: string[], timeoutMs: number): Promise<number[][]> => {
    assertConfigured();
    let res: Response;
    try {
      res = await postJsonWithRetry(
        OPENAI_EMBEDDINGS_URL,
        { Authorization: `Bearer ${apiKey}` },
        { model, input: inputs, dimensions, encoding_format: 'float' },
        timeoutMs,
        config.retry,
      );
    } catch (err) {
      if (err instanceof NetworkError) {
        throw new EmbeddingUnavailableError(`OpenAI embeddings not reachable at ${OPENAI_EMBEDDINGS_URL}: ${err.message}`);
      }
      throw err;
    }
    if (!res.ok) {
      const { detail, code } = await openAiError(res, apiKey);
      throw fail(res.status, detail, code);
    }

    const data = ((await res.json()) as OpenAiEmbeddingResponse).data;
    if (!Array.isArray(data) || data.length !== inputs.length) {
      throw new Error(`OpenAI returned ${Array.isArray(data) ? data.length : 'no'} embeddings for ${inputs.length} inputs`);
    }
    // Responses carry an `index` per item; place by it so order never depends on array order.
    const out: (number[] | undefined)[] = new Array(inputs.length).fill(undefined);
    for (const item of data) {
      const i = item.index;
      if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= inputs.length || out[i] !== undefined) {
        throw new Error(`OpenAI returned an invalid or duplicate embedding index (${String(i)})`);
      }
      const v = item.embedding;
      if (!Array.isArray(v) || v.length !== EMBEDDING_COLUMN_DIMS) {
        throw new Error(
          `OpenAI (${model}, dimensions=${dimensions}) returned a ${Array.isArray(v) ? v.length : typeof v}-dim vector at index ${i}; ` +
          `expected ${EMBEDDING_COLUMN_DIMS}`);
      }
      if (v.some(x => typeof x !== 'number' || !Number.isFinite(x))) {
        throw new Error(`OpenAI returned a non-numeric value in the vector at index ${i}`);
      }
      out[i] = v as number[];
    }
    return out as number[][];
  };

  // Return the require text.
  const requireText = (texts: string[]): void => {
    if (texts.some(t => t.length === 0)) throw new Error('Cannot embed an empty text (OpenAI rejects empty inputs)');
  };

  return {
    name: 'openai',
    modelVersion: `openai:${model}:${dimensions}`,
    dimensions,
    assertConfigured,

    // Readiness: fetches the model's metadata — no tokens, no cost — which
    // proves the key works and the API is reachable.
    async probe(): Promise<void> {
      assertConfigured();
      let res: Response;
      try {
        res = await fetch(`${OPENAI_MODELS_URL}/${encodeURIComponent(model)}`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
      } catch (err) {
        throw new EmbeddingUnavailableError(`OpenAI not reachable at ${OPENAI_MODELS_URL}: ${(err as Error).message}`);
      }
      if (!res.ok) {
        const { detail, code } = await openAiError(res, apiKey);
        throw fail(res.status, detail, code);
      }
    },

    // OpenAI models have no query/passage distinction, so isQuery is unused.
    async embed(text: string, _isQuery: boolean): Promise<number[]> {
      requireText([text]);
      const [vec] = await request([text], SINGLE_TIMEOUT_MS);
      logger.info(`[EMBEDDING] ✅ Generated ${vec.length}-dim vector via openai ${model}`);
      return vec;
    },

    // Get embeddings for a batch of texts.
    async embedBatch(texts: string[]): Promise<number[][]> {
      requireText(texts);
      const all: number[][] = [];
      for (let start = 0; start < texts.length;) {
        let end = start;
        let chars = 0;
        while (end < texts.length && end - start < MAX_INPUTS_PER_REQUEST && (end === start || chars + texts[end].length <= MAX_CHARS_PER_REQUEST)) {
          chars += texts[end].length;
          end++;
        }
        all.push(...await request(texts.slice(start, end), BATCH_TIMEOUT_MS));
        start = end;
      }
      logger.info(`[EMBEDDING] ✅ Generated ${all.length} ${EMBEDDING_COLUMN_DIMS}-dim vectors via openai ${model}`);
      return all;
    },
  };
}
