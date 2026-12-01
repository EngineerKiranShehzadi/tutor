import dotenv from 'dotenv';
import path from 'path';
import type { LlmThinking } from '../llm/llm.types';

dotenv.config({ path: path.join(__dirname, '../../.env') });

// Read a required environment setting.
const required = (key: string): string => {
  const val = process.env[key];
  if (!val) throw new Error(`Missing required env var: ${key}`);
  return val;
};

// Read an optional environment value with a fallback.
const optional = (key: string, fallback: string): string =>
  process.env[key] ?? fallback;

// HS256 is only as strong as its key: anything under 32 bytes (256 bits) can be
// brute-forced offline from a single captured token. Production refuses to boot
// with one; other environments get a warning so throwaway setups still run.
const MIN_JWT_SECRET_BYTES = 32;
// Read the signing secret and check its length.
const jwtSecret = (key: string): string => {
  const val = required(key);
  if (Buffer.byteLength(val, 'utf8') < MIN_JWT_SECRET_BYTES) {
    const msg = `${key} is shorter than ${MIN_JWT_SECRET_BYTES} bytes — use a random value, e.g. \`openssl rand -hex 32\``;
    if (process.env.NODE_ENV === 'production') throw new Error(msg);
    console.warn(`[ENV] WARNING: ${msg}`);
  }
  return val;
};

// Numeric settings fail fast: unset or blank uses the default, but a value
// that is set and invalid stops boot with a clear message. Before, a typo such
// as INPUT_GUARDRAIL_MAX_CHARS=8k became NaN (every comparison false — the
// guard silently off) or quietly fell back to the default.
const rawEnv = (key: string): string => (process.env[key] ?? '').trim();

// Read an environment setting as a nonnegative integer.
const nonNegativeInt = (key: string, fallback: number): number => {
  const raw = rawEnv(key);
  if (raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${key} must be a non-negative integer (got "${raw}")`);
  return Number(raw);
};

// A string from env; unset or blank falls back (unlike optional(), which keeps '').
const nonBlank = (key: string, fallback: string): string =>
  (process.env[key] ?? '').trim() || fallback;

// A finite number from env; unset or blank falls back, anything else must parse.
const finiteFloat = (key: string, fallback: number): number => {
  const raw = rawEnv(key);
  if (raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${key} must be a number (got "${raw}")`);
  return n;
};

// Read an environment setting as a positive integer.
const positiveInt = (key: string, fallback: number): number => {
  const raw = rawEnv(key);
  if (raw === '') return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) <= 0) throw new Error(`${key} must be a positive integer (got "${raw}")`);
  return Number(raw);
};

// Per-task thinking effort (off|minimal|low|medium|high). An unrecognised
// value falls back to the task's default rather than failing boot.
const THINKING_LEVELS: readonly LlmThinking[] = ['off', 'minimal', 'low', 'medium', 'high'];
// Read the selected reasoning setting.
const thinking = (key: string, fallback: LlmThinking): LlmThinking => {
  const raw = (process.env[key] ?? '').trim().toLowerCase();
  return (THINKING_LEVELS as readonly string[]).includes(raw) ? (raw as LlmThinking) : fallback;
};

export interface LlmPrice { inputPer1M: number; outputPer1M: number }

// Built-in price for the production model (USD per 1M tokens, standard tier),
// so rag_request_log.est_cost_usd is never NULL for it even when
// LLM_PRICING_JSON is unset. A model with no price here or in LLM_PRICING_JSON
// makes the whole request's cost NULL, and smoke:providers refuses to call it
// (its spend cap cannot bound an unpriced call). gpt-6-luna: $0.10 input,
// $0.01 cached input, $0.50 output. Input is priced as uncached, so the
// estimate errs high. Entries in LLM_PRICING_JSON override or add to this.
export const DEFAULT_LLM_PRICING: Record<string, LlmPrice> = {
  'gpt-6-luna': { inputPer1M: 0.10, outputPer1M: 0.50 },
};

// LLM_PRICING_JSON: {"<model>":{"inputPer1M":<usd>,"outputPer1M":<usd>}}.
// Malformed JSON or entries are ignored (never throw at boot); a model with
// no valid entry simply gets est_cost_usd = NULL in rag_request_log.
const parseLlmPricing = (raw: string): Record<string, LlmPrice> => {
  const out: Record<string, LlmPrice> = {};
  if (!raw.trim()) return out;
  try {
    const parsed = JSON.parse(raw) as Record<string, { inputPer1M?: unknown; outputPer1M?: unknown }>;
    for (const [model, p] of Object.entries(parsed ?? {})) {
      if (
        typeof p?.inputPer1M === 'number' && Number.isFinite(p.inputPer1M) && p.inputPer1M >= 0 &&
        typeof p?.outputPer1M === 'number' && Number.isFinite(p.outputPer1M) && p.outputPer1M >= 0
      ) {
        out[model] = { inputPer1M: p.inputPer1M, outputPer1M: p.outputPer1M };
      }
    }
  } catch {
    // ignore — see comment above
  }
  return out;
};

// Every LLM task defaults to OpenAI gpt-6-luna, so a missing *_LLM_PROVIDER /
// *_LLM_MODEL line selects the production model, never another provider.
const DEFAULT_LLM_PROVIDER = 'openai';
const DEFAULT_LLM_MODEL = 'gpt-6-luna';

// The answer model's retry fallback (used once an answer call has failed twice)
// must be a model of the SAME provider. Unset, it retries RAG_ANSWER_MODEL.
const RAG_PROVIDER = optional('RAG_LLM_PROVIDER', DEFAULT_LLM_PROVIDER);
const RAG_MODEL = optional('RAG_ANSWER_MODEL', DEFAULT_LLM_MODEL);
const RAG_FALLBACK_MODEL = nonBlank('RAG_ANSWER_FALLBACK_MODEL', '') || RAG_MODEL;

export const env = {
  NODE_ENV:      optional('NODE_ENV', 'development'),
  PORT:          positiveInt('PORT', 5000),
  // Timezone used whenever activity is grouped into days (My activity page,
  // learning streak, peak hour). Postgres stores every timestamp in UTC, so
  // without this a question asked at 02:00 in Pakistan (UTC+5) is counted on
  // the previous day. Any IANA zone name is accepted.
  REPORTING_TIMEZONE: optional('REPORTING_TIMEZONE', 'Asia/Karachi'),
  // Express 'trust proxy'. Behind a load balancer / reverse proxy req.ip is the
  // proxy's address unless this is set, so every IP-based limit would put all
  // users in one bucket. Number = proxy hops to trust; 'false' = none; any
  // other value is passed to Express as-is (e.g. 'loopback'). Default: 1 hop in
  // production, none otherwise. Do not trust hops you don't have — clients
  // could then pick their own IP via X-Forwarded-For.
  // Unexpected (500) errors: also log the raw message and stack. They can
  // contain user content, so off by default in production (A18).
  LOG_ERROR_DETAILS: optional('LOG_ERROR_DETAILS', optional('NODE_ENV', 'development') === 'production' ? 'false' : 'true') === 'true',
  // GraphQL: schema introspection is on outside production only; every
  // operation is rejected beyond these limits (graphql/query-limits.ts).
  GRAPHQL: {
    INTROSPECTION: optional('GRAPHQL_INTROSPECTION', optional('NODE_ENV', 'development') === 'production' ? 'false' : 'true') === 'true',
    MAX_DEPTH:  positiveInt('GRAPHQL_MAX_DEPTH', 10),
    MAX_FIELDS: positiveInt('GRAPHQL_MAX_FIELDS', 200),
  },
  TRUST_PROXY: ((): boolean | number | string => {
    const raw = optional('TRUST_PROXY', optional('NODE_ENV', 'development') === 'production' ? '1' : 'false').trim();
    if (raw === 'false' || raw === '0' || raw === '') return false;
    if (raw === 'true') return true;
    return /^\d+$/.test(raw) ? parseInt(raw, 10) : raw;
  })(),
  FRONTEND_URL:  optional('FRONTEND_URL', 'http://localhost:3000'),
  // Domain attribute for the auth cookies. Leave blank when the frontend and the
  // API share a host (cookies ignore ports, so localhost:3000/5000 is fine). Set
  // it to the shared parent (e.g. example.com) when they are on different
  // subdomains: the frontend's middleware.ts must be able to see the refresh
  // cookie to let a signed-in visitor through.
  COOKIE_DOMAIN: optional('COOKIE_DOMAIN', '').trim(),
  // Upper bound for a graceful shutdown (SIGTERM/SIGINT): finishing in-flight
  // requests, flushing traces to Phoenix and closing the DB pool. If it is
  // not done by then, the process exits with code 1. See server.ts.
  SHUTDOWN_TIMEOUT_MS: positiveInt('SHUTDOWN_TIMEOUT_MS', 10000),

  // Experimental: route askLectureAgent through the agentic RAG graph
  // (rag/agentic-graph) instead of the legacy straight-line pipeline. Off by
  // default — when off, behaviour is exactly as before. See the graph's
  // README for what the graph mode currently does and does not re-apply
  // (output guardrail, answer-memory, streaming).
  AGENTIC_GRAPH_ENABLED: optional('AGENTIC_GRAPH_ENABLED', 'false') === 'true',

  // Agentic graph: whether the Clarification agent may ask the student a
  // clarifying question. When false, the graph always proceeds straight to
  // retrieval (an off-topic or vague question gets the honest "not found"
  // instead of a clarifying question). Set false for single-shot evaluation
  // runs, where a clarifying question would otherwise count as a wrong answer.
  CLARIFICATION_ENABLED: optional('CLARIFICATION_ENABLED', 'true') === 'true',

  // Agentic graph: whether the CRAG Relevance Grader runs. When false, the
  // grader always returns RELEVANT, so generation proceeds on the retrieved
  // chunks (the generator still refuses truly-uncovered context). Useful to
  // A/B the grader's value on a corpus whose retrieval is already strong.
  GRADER_ENABLED: optional('GRADER_ENABLED', 'true') === 'true',

  // Production only: also write logs/error.log and logs/combined.log (10 MB
  // size rotation, 5 files). Off by default — production logs go to the
  // console as JSON. See utils/logger.ts.
  LOG_TO_FILE: optional('LOG_TO_FILE', 'false') === 'true',

  // Dataset pipeline (dataset-version.service.ts). How long to wait before
  // retrying a build that is paused because the embedding service is down.
  DATASET: {
    RETRY_DELAY_MS: positiveInt('DATASET_RETRY_DELAY_MS', 15000),
    // Chunks per embedding request; 1 = per-chunk (/embed). Batching is meant for a
    // GPU or a remote embedder; on a CPU-only box it is slower. Measured on the
    // local CPU server, lecture 4 (329 chunks): per-chunk 111 s, batch 8 128 s,
    // batch 32 158 s; vectors identical (min cosine 0.9999999999991).
    EMBED_BATCH: positiveInt('DATASET_EMBED_BATCH', 1),
    // A build waiting on an embedding outage / rate limit is failed after this
    // long without progress (0 = wait forever). Admins can also cancel it.
    // Upload limits, checked before the spreadsheet is parsed (A4). Real lecture
    // datasets: ≤ 545 rows, 10 columns, < 1 MB uncompressed, ≤ 17 zip entries.
    // Parsing runs on the request thread that also serves student chat, and
    // every dry run pays it, so the defaults sit a few times above real data,
    // not 100×: at 5,000 rows × 100 columns one parse blocked ~2.8 s; at
    // 1,000 × 20 it is ~0.1 s. Raise them per deployment if a lecture needs it.
    // Compressed .xlsx upload size (multer); bigger uploads get HTTP 413.
    MAX_UPLOAD_BYTES:       positiveInt('DATASET_MAX_UPLOAD_MB', 10) * 1024 * 1024,
    MAX_ROWS:               positiveInt('DATASET_MAX_ROWS', 1000),
    MAX_COLUMNS:            positiveInt('DATASET_MAX_COLUMNS', 20),
    MAX_UNCOMPRESSED_BYTES: positiveInt('DATASET_MAX_UNCOMPRESSED_MB', 5) * 1024 * 1024,
    MAX_ZIP_ENTRIES:        positiveInt('DATASET_MAX_ZIP_ENTRIES', 500),
    OUTAGE_MAX_MS:          nonNegativeInt('DATASET_OUTAGE_MAX_MINUTES', 360) * 60_000,
  },

  DB: {
    HOST:     optional('DB_HOST', 'localhost'),
    PORT:     positiveInt('DB_PORT', 5432),
    NAME:     optional('DB_NAME', 'askaitutor'),
    USER:     optional('DB_USER', 'postgres'),
    PASSWORD: required('DB_PASSWORD'),
    URL:      optional('DATABASE_URL', ''),
  },

  JWT: {
    SECRET:              jwtSecret('JWT_SECRET'),
    EXPIRES_IN:          optional('JWT_EXPIRES_IN', '15m'),
    REFRESH_SECRET:      jwtSecret('JWT_REFRESH_SECRET'),
    REFRESH_EXPIRES_IN:  optional('JWT_REFRESH_EXPIRES_IN', '7d'),
  },

  EMAIL: {
    HOST:       optional('EMAIL_HOST', 'smtp.gmail.com'),
    PORT:       positiveInt('EMAIL_PORT', 587),
    SECURE:     optional('EMAIL_SECURE', 'false') === 'true',
    USER:       optional('EMAIL_USER', ''),
    PASSWORD:   optional('EMAIL_PASSWORD', ''),
    FROM_NAME:  optional('EMAIL_FROM_NAME', 'AskAITutor'),
  },

  RATE_LIMIT: {
    WINDOW_MS:    positiveInt('RATE_LIMIT_WINDOW_MS', 900000),
    MAX:          positiveInt('RATE_LIMIT_MAX', 100),
    AUTH_MAX:     positiveInt('AUTH_RATE_LIMIT_MAX', 10),
    // Per authenticated user per window (anonymous traffic uses MAX per IP).
    USER_MAX:     positiveInt('RATE_LIMIT_USER_MAX', 1000),
  },

  BCRYPT_SALT_ROUNDS: positiveInt('BCRYPT_SALT_ROUNDS', 12),

  GOOGLE: {
    CLIENT_ID:     optional('GOOGLE_CLIENT_ID', ''),
    CLIENT_SECRET: optional('GOOGLE_CLIENT_SECRET', ''),
    CALLBACK_URL:  optional('GOOGLE_CALLBACK_URL', 'http://localhost:5000/api/v1/auth/google/callback'),
  },

  // Optional, server-only credentials for explicit student video requests.
  // Ordinary lecture chat does not require or use this key.
  YOUTUBE: {
    API_KEY: optional('YOUTUBE_API_KEY', '').trim(),
  },

  // Raw dataset archival only — see services/datasets/s3-storage.service.ts. Not
  // read anywhere else in the app. Left unset by default (not `required()`)
  // so the app still boots without AWS configured; the upload endpoint fails
  // fast with a clear error only if a dataset is actually uploaded before
  // these are set.
  S3: {
    BUCKET_NAME:      optional('S3_DATASET_BUCKET', ''),
    REGION:           optional('S3_REGION', optional('AWS_REGION', '')),
    ACCESS_KEY_ID:    optional('AWS_ACCESS_KEY_ID', ''),
    SECRET_ACCESS_KEY: optional('AWS_SECRET_ACCESS_KEY', ''),
  },

  RAG_MEMORY: {
    // Semantic (embedding-similarity) answer-memory reuse stays off until
    // evaluated on real lecture questions — see eval-memory-threshold.ts.
    // Exact-normalized-question reuse is unaffected by this flag.
    SEMANTIC_ENABLED: optional('RAG_MEMORY_SEMANTIC_ENABLED', 'false') === 'true',
    // No default is guessed here on purpose — an unset/invalid threshold
    // means semantic lookups are skipped safely (see rag-answer-memory.service.ts).
    SIMILARITY_THRESHOLD: process.env.RAG_MEMORY_SIMILARITY_THRESHOLD
      ? parseFloat(process.env.RAG_MEMORY_SIMILARITY_THRESHOLD)
      : null,
  },

  OBSERVABILITY: {
    // Master switch — off by default. When false, no tracing work happens
    // beyond assembling the in-memory trace object chat.service.ts always
    // builds (cheap); no Phoenix export is attempted either way unless
    // PHOENIX_ENABLED is also true.
    ENABLED: optional('OBSERVABILITY_ENABLED', 'false') === 'true',
    SAMPLE_RATE: finiteFloat('OBSERVABILITY_SAMPLE_RATE', 1),
    // Traces slower than this are always exported to Phoenix, whatever
    // SAMPLE_RATE says (see observability/sampling.ts).
    SLOW_TRACE_MS: positiveInt('OBSERVABILITY_SLOW_TRACE_MS', 10000),
    // Opt-in content capture (truncated question/answer/chunk previews on
    // spans and in admin trace detail). Independent of NODE_ENV — operators
    // decide per-environment; see MAX_CONTENT_LENGTH for the truncation cap.
    CAPTURE_CONTENT: optional('OBSERVABILITY_CAPTURE_CONTENT', 'false') === 'true',
    MAX_CONTENT_LENGTH: positiveInt('OBSERVABILITY_MAX_CONTENT_LENGTH', 20000),
    RETENTION_DAYS: positiveInt('OBSERVABILITY_RETENTION_DAYS', 90),

    PHOENIX_ENABLED:  optional('PHOENIX_ENABLED', 'false') === 'true',
    // OTLP trace-ingestion endpoint (export path). PHOENIX_OTLP_ENDPOINT is
    // the preferred name; PHOENIX_ENDPOINT is kept as a back-compat alias
    // for existing .env files/deployments that already set it.
    PHOENIX_ENDPOINT: optional('PHOENIX_OTLP_ENDPOINT', optional('PHOENIX_ENDPOINT', '')),
    // Root URL of the Phoenix server itself (no /v1/traces suffix) — used
    // by the observability query layer to read traces back for the admin
    // UI. Separate from PHOENIX_ENDPOINT/PHOENIX_OTLP_ENDPOINT above,
    // which are the OTLP ingest path, not the server root.
    PHOENIX_BASE_URL:    optional('PHOENIX_BASE_URL', 'http://localhost:6006'),
    PHOENIX_PROJECT_NAME: optional('PHOENIX_PROJECT_NAME', 'askaitutor-rag'),
    // Phoenix URL an admin opens in their browser (may differ from
    // PHOENIX_BASE_URL, the backend-to-Phoenix URL). Empty = no trace links
    // in /monitor/attention. Trailing slash stripped.
    PHOENIX_PUBLIC_URL: optional('PHOENIX_PUBLIC_URL', '').trim().replace(/\/+$/, ''),
    // Optional bearer auth for both the OTLP exporter and the read-back
    // client. Never sent to the frontend — see observability.routes.ts.
    PHOENIX_API_KEY: optional('PHOENIX_API_KEY', ''),
    PHOENIX_QUERY_TIMEOUT_MS: positiveInt('PHOENIX_QUERY_TIMEOUT_MS', 10000),
    PHOENIX_OVERVIEW_CACHE_TTL_MS: nonNegativeInt('PHOENIX_OVERVIEW_CACHE_TTL_MS', 15000),

    // One rag_request_log row per askLectureAgent call (see
    // observability/request-log.service.ts). Postgres-only; independent of
    // Phoenix. A failed write only logs a warning.
    REQUEST_LOG_ENABLED: optional('REQUEST_LOG_ENABLED', 'true') === 'true',
    // Per-model USD prices used to fill rag_request_log.est_cost_usd. Unknown
    // model or missing token counts -> NULL, never a guess.
    LLM_PRICING: { ...DEFAULT_LLM_PRICING, ...parseLlmPricing(optional('LLM_PRICING_JSON', '')) },

    ALERTS_ENABLED: optional('OBSERVABILITY_ALERTS_ENABLED', 'false') === 'true',
    // Email alert rules (observability/alerts.service.ts). Rates are 0..1.
    ALERT_CHECK_INTERVAL_MS: positiveInt('ALERT_CHECK_INTERVAL_MS', 300000),
    ALERT_WINDOW_MINUTES:    positiveInt('ALERT_WINDOW_MINUTES', 15),
    ALERT_MIN_REQUESTS:      nonNegativeInt('ALERT_MIN_REQUESTS', 20),
    ALERT_COOLDOWN_MINUTES:  nonNegativeInt('ALERT_COOLDOWN_MINUTES', 60),
    ALERT_ERROR_RATE:        finiteFloat('ALERT_ERROR_RATE', 0.05),
    ALERT_NOT_FOUND_RATE:    finiteFloat('ALERT_NOT_FOUND_RATE', 0.40),
    ALERT_P95_MS:            positiveInt('ALERT_P95_MS', 15000),
    // Comma-separated; empty = every user with role ADMIN.
    ALERT_EMAILS: optional('ALERT_EMAILS', '').split(',').map(e => e.trim()).filter(Boolean),
    ALERT_CONSECUTIVE_HEALTH_FAILURES: positiveInt('ALERT_CONSECUTIVE_HEALTH_FAILURES', 3),
  },

  HEALTH: {
    CACHE_TTL_MS:          nonNegativeInt('HEALTH_CHECK_CACHE_TTL_MS', 60000),
    // How often the maintenance scheduler records a readiness check into
    // health_check_log, which is what the System Health page reads uptime and
    // last-failure from. Five minutes is 288 samples a day per component: fine
    // for the free provider probes, and fine for Neon storage with retention.
    // Well above CACHE_TTL_MS, so every poll measures rather than re-reading a
    // cached result.
    POLL_INTERVAL_MS:      positiveInt('HEALTH_POLL_INTERVAL_MS', 300000),
  },

  // ── Provider-neutral LLM configuration ─────────────────────────
  // Every LLM-dependent service picks its provider+model from here rather
  // than hardcoding either — see src/llm/llm-provider.resolver.ts, which has
  // the registered adapter (openai) and throws a clear error
  // for any other PROVIDER value. config/llm-providers.ts checks the selected
  // providers' keys at startup.
  LLM: {
    // OpenAI Chat Completions (llm/providers/openai-llm.provider.ts). The same
    // OPENAI_API_KEY variable as RETRIEVAL.OPENAI_API_KEY (one key covers
    // embedding and the LLM tasks); read here so the LLM layer never imports
    // retrieval config.
    OPENAI: {
      API_KEY:  nonBlank('OPENAI_API_KEY', ''),
      BASE_URL: nonBlank('OPENAI_BASE_URL', 'https://api.openai.com/v1'),
    },
    GEMINI: {
      API_KEY: nonBlank('GEMINI_API_KEY', ''),
      QUIZ_MAX_RPM: positiveInt('GEMINI_QUIZ_MAX_RPM', 10),
    },
    QUIZ: {
      MODEL: nonBlank('QUIZ_GEMINI_MODEL', 'gemini-3.5-flash-lite'),
    },
    RAG_ANSWER: {
      PROVIDER:        RAG_PROVIDER,
      MODEL:           RAG_MODEL,
      THINKING: thinking('RAG_ANSWER_THINKING', 'low'),
      // Used once retry attempts exceed answer-generation.service.ts's own
      // attempt<=2 threshold. Same provider only — see RAG_FALLBACK_MODEL.
      FALLBACK_MODEL:  RAG_FALLBACK_MODEL,
      // Deadline for one grounded-answer call (streaming or not). The largest
      // LLM budget in the pipeline — thinking plus up to 8192 output tokens —
      // but never unbounded: a stuck call would otherwise hold the request
      // (and, on SSE, the heartbeat-kept socket) open forever. Each retry
      // attempt gets its own deadline; a timeout itself is not retried.
      TIMEOUT_MS:      positiveInt('RAG_ANSWER_TIMEOUT_MS', 45000),
    },
    QUERY_ROUTER: {
      PROVIDER: optional('QUERY_ROUTER_LLM_PROVIDER', DEFAULT_LLM_PROVIDER),
      MODEL:    optional('QUERY_ROUTER_LLM_MODEL', DEFAULT_LLM_MODEL),
      THINKING: thinking('QUERY_ROUTER_THINKING', 'minimal'),
    },
    // Natural reply to greetings/small talk (services/greeting-response.
    // service.ts). Higher temperature than the classifiers so replies vary;
    // falls back to a fixed message if the call fails.
    GREETING: {
      PROVIDER:    optional('GREETING_LLM_PROVIDER', DEFAULT_LLM_PROVIDER),
      MODEL:       optional('GREETING_LLM_MODEL', DEFAULT_LLM_MODEL),
      THINKING: thinking('GREETING_THINKING', 'minimal'),
      TIMEOUT_MS:  positiveInt('GREETING_LLM_TIMEOUT_MS', 6000),
      TEMPERATURE: finiteFloat('GREETING_LLM_TEMPERATURE', 0.7),
    },
    QUERY_REWRITE: {
      PROVIDER: optional('QUERY_REWRITE_LLM_PROVIDER', DEFAULT_LLM_PROVIDER),
      MODEL:    optional('QUERY_REWRITE_LLM_MODEL', DEFAULT_LLM_MODEL),
      THINKING: thinking('QUERY_REWRITE_THINKING', 'minimal'),
    },
    LECTURE_SUMMARY: {
      PROVIDER: optional('LECTURE_SUMMARY_LLM_PROVIDER', DEFAULT_LLM_PROVIDER),
      MODEL:    optional('LECTURE_SUMMARY_LLM_MODEL', DEFAULT_LLM_MODEL),
      // Bump this whenever the lecture-summary prompt/format changes. Saved
      // summaries with an older fingerprint are rebuilt in the background.
      PROMPT_VERSION: optional('LECTURE_SUMMARY_PROMPT_VERSION', 'lecture-summary-v1'),
      THINKING: thinking('LECTURE_SUMMARY_THINKING', 'low'),
    },
    GUARDRAIL: {
      // Separate from INPUT_GUARDRAIL_INJECTION_ENABLED below: that flag
      // controls whether PromptInjectionGuard runs at all; this one controls
      // whether its Stage B semantic classifier may be used for genuinely
      // ambiguous input once Stage A's deterministic signals can't decide.
      ENABLED:     optional('GUARDRAIL_LLM_ENABLED', 'true') === 'true',
      PROVIDER:    optional('GUARDRAIL_LLM_PROVIDER', DEFAULT_LLM_PROVIDER),
      MODEL:       optional('GUARDRAIL_LLM_MODEL', DEFAULT_LLM_MODEL),
      THINKING: thinking('GUARDRAIL_THINKING', 'minimal'),
      TIMEOUT_MS:  positiveInt('GUARDRAIL_LLM_TIMEOUT_MS', 4000),
      TEMPERATURE: finiteFloat('GUARDRAIL_LLM_TEMPERATURE', 0),
    },
    // Used by the single DIRECT/DECOMPOSE structured-output call in
    // rag/query-processing/decomposition/subquery-decomposition.service.ts —
    // only reached for candidate compound queries (see compound-query.
    // detector.ts), never on every question.
    QUERY_DECOMPOSITION: {
      PROVIDER:    optional('QUERY_DECOMPOSITION_LLM_PROVIDER', DEFAULT_LLM_PROVIDER),
      MODEL:       optional('QUERY_DECOMPOSITION_LLM_MODEL', DEFAULT_LLM_MODEL),
      THINKING: thinking('QUERY_DECOMPOSITION_THINKING', 'minimal'),
      TIMEOUT_MS:  positiveInt('QUERY_DECOMPOSITION_LLM_TIMEOUT_MS', 4000),
      TEMPERATURE: finiteFloat('QUERY_DECOMPOSITION_LLM_TEMPERATURE', 0),
    },
    // Used by the STOP/RETRIEVE planner in rag/query-processing/
    // adaptive-retrieval/adaptive-retrieval-planner.service.ts — only
    // reached when Selective Subquery Decomposition already found an
    // uncovered aspect via its existing deterministic coverage signal,
    // never on every question and never as a second call for a query
    // decomposition already resolved.
    ADAPTIVE_RETRIEVAL: {
      PROVIDER:    optional('ADAPTIVE_RETRIEVAL_LLM_PROVIDER', DEFAULT_LLM_PROVIDER),
      MODEL:       optional('ADAPTIVE_RETRIEVAL_LLM_MODEL', DEFAULT_LLM_MODEL),
      THINKING: thinking('ADAPTIVE_RETRIEVAL_THINKING', 'minimal'),
      TIMEOUT_MS:  positiveInt('ADAPTIVE_RETRIEVAL_LLM_TIMEOUT_MS', 4000),
      TEMPERATURE: finiteFloat('ADAPTIVE_RETRIEVAL_LLM_TEMPERATURE', 0),
    },
    // Used by both the groundedness verifier and the bounded revision
    // rewrite in rag/guardrails/output/ — deliberately independent of
    // RAG_ANSWER_MODEL (the generator) so a different/cheaper/stricter
    // model can judge/correct output without touching generation config.
    ANSWER_VERIFICATION: {
      PROVIDER:    optional('ANSWER_VERIFICATION_LLM_PROVIDER', DEFAULT_LLM_PROVIDER),
      MODEL:       optional('ANSWER_VERIFICATION_LLM_MODEL', DEFAULT_LLM_MODEL),
      THINKING: thinking('ANSWER_VERIFICATION_THINKING', 'off'),
      TIMEOUT_MS:  positiveInt('ANSWER_VERIFICATION_LLM_TIMEOUT_MS', 8000),
      TEMPERATURE: finiteFloat('ANSWER_VERIFICATION_LLM_TEMPERATURE', 0),
      // Output cap for the verdict call. Reasoning tokens count against it, so
      // raise this if ANSWER_VERIFICATION_THINKING is raised.
      MAX_OUTPUT_TOKENS: positiveInt('ANSWER_VERIFICATION_MAX_OUTPUT_TOKENS', 500),
    },
    // Used only when Selective Output Format Validation finds a grounded
    // answer that doesn't structurally match an explicitly requested
    // LIST/TABLE — see rag/guardrails/output/format/response-format-repair.
    // service.ts. Most LIST cases never reach this call at all (a cheap
    // deterministic repair handles the common case first). Deliberately
    // independent of RAG_ANSWER_MODEL/ANSWER_VERIFICATION_MODEL — this only
    // ever reformats, never regenerates or re-judges content.
    OUTPUT_FORMAT_REPAIR: {
      PROVIDER:    optional('OUTPUT_FORMAT_REPAIR_LLM_PROVIDER', DEFAULT_LLM_PROVIDER),
      MODEL:       optional('OUTPUT_FORMAT_REPAIR_LLM_MODEL', DEFAULT_LLM_MODEL),
      THINKING: thinking('OUTPUT_FORMAT_REPAIR_THINKING', 'minimal'),
      TIMEOUT_MS:  positiveInt('OUTPUT_FORMAT_REPAIR_LLM_TIMEOUT_MS', 4000),
      TEMPERATURE: finiteFloat('OUTPUT_FORMAT_REPAIR_LLM_TEMPERATURE', 0),
    },
    // ── Agentic RAG graph agents (rag/agentic-graph) ──────────────────
    // Each has its own task config so provider/model can be tuned per agent.
    // TEMPERATURE defaults to 0 for every one of them: these are judgment /
    // expansion steps whose output must be stable run-to-run, which is what
    // keeps the graph reproducible for evaluation.
    RELEVANCE_GRADER: {
      PROVIDER:    optional('RELEVANCE_GRADER_LLM_PROVIDER', DEFAULT_LLM_PROVIDER),
      MODEL:       optional('RELEVANCE_GRADER_LLM_MODEL', DEFAULT_LLM_MODEL),
      TIMEOUT_MS:  positiveInt('RELEVANCE_GRADER_LLM_TIMEOUT_MS', 6000),
      TEMPERATURE: finiteFloat('RELEVANCE_GRADER_LLM_TEMPERATURE', 0),
    },
    ANSWER_USEFULNESS: {
      PROVIDER:    optional('ANSWER_USEFULNESS_LLM_PROVIDER', DEFAULT_LLM_PROVIDER),
      MODEL:       optional('ANSWER_USEFULNESS_LLM_MODEL', DEFAULT_LLM_MODEL),
      TIMEOUT_MS:  positiveInt('ANSWER_USEFULNESS_LLM_TIMEOUT_MS', 6000),
      TEMPERATURE: finiteFloat('ANSWER_USEFULNESS_LLM_TEMPERATURE', 0),
    },
    CLARITY_ASSESSOR: {
      PROVIDER:    optional('CLARITY_ASSESSOR_LLM_PROVIDER', DEFAULT_LLM_PROVIDER),
      MODEL:       optional('CLARITY_ASSESSOR_LLM_MODEL', DEFAULT_LLM_MODEL),
      TIMEOUT_MS:  positiveInt('CLARITY_ASSESSOR_LLM_TIMEOUT_MS', 5000),
      TEMPERATURE: finiteFloat('CLARITY_ASSESSOR_LLM_TEMPERATURE', 0),
    },
    HYDE: {
      PROVIDER:    optional('HYDE_LLM_PROVIDER', DEFAULT_LLM_PROVIDER),
      MODEL:       optional('HYDE_LLM_MODEL', DEFAULT_LLM_MODEL),
      TIMEOUT_MS:  positiveInt('HYDE_LLM_TIMEOUT_MS', 6000),
      TEMPERATURE: finiteFloat('HYDE_LLM_TEMPERATURE', 0),
    },
    MULTI_QUERY: {
      PROVIDER:    optional('MULTI_QUERY_LLM_PROVIDER', DEFAULT_LLM_PROVIDER),
      MODEL:       optional('MULTI_QUERY_LLM_MODEL', DEFAULT_LLM_MODEL),
      TIMEOUT_MS:  positiveInt('MULTI_QUERY_LLM_TIMEOUT_MS', 6000),
      TEMPERATURE: finiteFloat('MULTI_QUERY_LLM_TEMPERATURE', 0),
    },
  },

  // ── Input Guardrail (pre-query) ─────────────────────────────────
  // Runs before query-router.service.ts — see rag/guardrails/input/
  // input-guardrail.service.ts. Application-level limits, deliberately
  // independent of whatever context window the configured model supports.
  // Retrieval backends and cut-offs. Provider names are resolved only by
  // embedding/embedding-provider.resolver.ts and rerank/rerank-provider.
  // resolver.ts. Changing the embedding provider/model changes
  // EMBEDDING_MODEL_VERSION, which invalidates stored vectors and cached
  // answers — re-embed first.
  RETRIEVAL: {
    EMBEDDING_PROVIDER: nonBlank('EMBEDDING_PROVIDER', 'local-http'),
    RERANK_PROVIDER:    nonBlank('RERANK_PROVIDER', 'local-http'),
    // Hosted-provider settings. Each key is only required when its provider is
    // selected — checked once at startup (see config/retrieval-providers.ts).
    // Blank = the provider's own default (embedding-provider.resolver.ts:
    // text-embedding-3-small for openai).
    EMBEDDING_MODEL:      nonBlank('EMBEDDING_MODEL', ''),
    // Must equal the database column (vector(1024)); anything else is rejected at startup.
    EMBEDDING_DIMENSIONS: positiveInt('EMBEDDING_DIMENSIONS', 1024),
    // A Voyage model name (Voyage's current "highest accuracy" reranker); the
    // local-http reranker ignores it.
    RERANK_MODEL:         nonBlank('RERANK_MODEL', 'rerank-3'),
    OPENAI_API_KEY:       nonBlank('OPENAI_API_KEY', ''),
    // The Voyage key: rerank only.
    VOYAGE_API_KEY:       nonBlank('VOYAGE_API_KEY', ''),
    // Minimum cosine similarity for a chunk to survive vector search.
    VECTOR_SIMILARITY_THRESHOLD: finiteFloat('VECTOR_SIMILARITY_THRESHOLD', 0.55),
    // Minimum reranker score for a chunk to be used as context.
    RERANK_MIN_SCORE: finiteFloat('RERANK_MIN_SCORE', 0.5),
    // "<embeddingProvider>:<rerankProvider>" the two thresholds above were tuned
    // with (npm run tune:thresholds). Scores from other providers are calibrated
    // differently, so a mismatch is refused at startup in production and warned
    // about elsewhere (config/retrieval-providers.ts).
    THRESHOLDS_TUNED_FOR: nonBlank('RETRIEVAL_THRESHOLDS_TUNED_FOR', 'local-http:local-http'),
    // Runs Postgres full-text search (migration 021) alongside dense vector
    // search on the single-query retrieval path and fuses both by Reciprocal
    // Rank Fusion — see vector-search.service.ts searchChunksHybrid. Added
    // 2026-11-03 for near-duplicate-phrasing questions (e.g. "slide 14" vs
    // "slide 15") that dense embeddings alone under-recall (S-R1). Off falls
    // back to the exact pre-existing vector-only behaviour.
    HYBRID_SEARCH_ENABLED: optional('HYBRID_SEARCH_ENABLED', 'true') === 'true',
    // Reciprocal Rank Fusion constant — standard default (Cormack et al.).
    // Lower values weight a result's exact rank more heavily; higher values
    // flatten the difference between e.g. rank 1 and rank 3.
    RRF_K: positiveInt('RRF_K', 60),
  },

  CHAT: {
    // How many prior turns of the session are passed to the router, rewriter
    // and answer prompt as follow-up context. 0 disables history.
    HISTORY_TURNS: nonNegativeInt('CHAT_HISTORY_TURNS', 10),
    // Per-student limits on asking the tutor (both GraphQL and /chat/ask-stream).
    // 0 disables. See services/chat/ask-quota.service.ts.
    RATE_LIMIT_PER_MINUTE: nonNegativeInt('CHAT_RATE_LIMIT_PER_MINUTE', 10),
    DAILY_QUESTION_LIMIT:  nonNegativeInt('CHAT_DAILY_QUESTION_LIMIT', 200),
  },

  INPUT_GUARDRAIL: {
    ENABLED:                  optional('INPUT_GUARDRAIL_ENABLED', 'true') === 'true',
    MAX_CHARS:                positiveInt('INPUT_GUARDRAIL_MAX_CHARS', 8000),
    MAX_TOKENS:               positiveInt('INPUT_GUARDRAIL_MAX_TOKENS', 2000),
    PII_ENABLED:              optional('INPUT_GUARDRAIL_PII_ENABLED', 'true') === 'true',
    INJECTION_ENABLED:        optional('INPUT_GUARDRAIL_INJECTION_ENABLED', 'true') === 'true',
    MALICIOUS_PAYLOAD_ENABLED: optional('INPUT_GUARDRAIL_MALICIOUS_PAYLOAD_ENABLED', 'true') === 'true',
  },

  // ── Selective Subquery Decomposition ────────────────────────────
  // Runs after routing/history-rewriting, on the effective self-contained
  // query — see rag/query-processing/decomposition/subquery-decomposition.
  // service.ts. A cheap deterministic gate (compound-query.detector.ts)
  // decides whether a query is even a candidate before any LLM call is
  // made, so this never adds latency to an ordinary question.
  QUERY_DECOMPOSITION: {
    ENABLED: optional('QUERY_DECOMPOSITION_ENABLED', 'true') === 'true',
    // Hard cap on fan-out — deliberately small; see subquery-decomposition.
    // prompt.ts's instruction to use the smallest useful number of
    // subqueries.
    MAX_SUBQUERIES: positiveInt('QUERY_DECOMPOSITION_MAX_SUBQUERIES', 3),
    // Context budget for a decomposed question: this many chunks per
    // subquery, capped at CONTEXT_MAX_CHUNKS (and never below the 5 a single
    // question gets). Coverage-aware selection still guarantees each covered
    // subquery a chunk; this only widens how many slots there are.
    CONTEXT_PER_SUBQUERY: positiveInt('QUERY_DECOMPOSITION_CONTEXT_PER_SUBQUERY', 4),
    CONTEXT_MAX_CHUNKS:   positiveInt('QUERY_DECOMPOSITION_CONTEXT_MAX_CHUNKS', 12),
  },

  // ── Iterative Adaptive Retrieval ─────────────────────────────────
  // Runs only when Selective Subquery Decomposition's existing coverage
  // signal already found a real evidence gap (one or more uncovered
  // subqueries) — see rag/query-processing/adaptive-retrieval/
  // adaptive-retrieval.service.ts. Never invoked for a query that didn't
  // decompose, and never invoked merely because a direct query's retrieval
  // was weak (see that service's doc comment for the rationale).
  ADAPTIVE_RETRIEVAL: {
    ENABLED: optional('ADAPTIVE_RETRIEVAL_ENABLED', 'true') === 'true',
    // Each iteration produces at most ONE new targeted retrieval query —
    // kept small on purpose; a higher value is supported but must be an
    // explicit operator choice, never the default.
    MAX_ITERATIONS: nonNegativeInt('ADAPTIVE_RETRIEVAL_MAX_ITERATIONS', 1),
  },

  // ── Answer Verification (post-generation output guardrail) ───────
  // Runs after the existing strict grounded generator produces a draft —
  // see rag/guardrails/output/output-guardrail.service.ts. Judges
  // groundedness against the exact evidence generation used, not a second
  // retrieval pass (Iterative Adaptive Retrieval already owns pre-
  // generation evidence gaps). Only reached for LLM-generated grounded
  // answers — never for GREETING's canned reply or a deterministic
  // not-found fallback.
  ANSWER_VERIFICATION: {
    ENABLED: optional('ANSWER_VERIFICATION_ENABLED', 'true') === 'true',
    // At most one bounded revise-then-reverify pass — never an open-ended
    // generate/verify/revise loop. A higher value is supported but must be
    // an explicit operator choice, never the default.
    MAX_REVISIONS: nonNegativeInt('ANSWER_VERIFICATION_MAX_REVISIONS', 1),
    // When the verifier itself could not run (timeout / provider error /
    // unparseable output, even after its one retry) there is no verdict
    // against the draft. Default false (fail closed): serve the conservative
    // "not found in this lecture" fallback. The verifier shares the provider
    // with the generator, so the slowdown that trips its timeout is the same
    // one most likely to have produced a bad draft. Set to true only as an
    // explicit operator choice: the unverified draft is then served (never
    // cached, still format/PII guarded).
    FAIL_OPEN_ON_VERIFIER_ERROR: optional('ANSWER_VERIFICATION_FAIL_OPEN', 'false') === 'true',
  },

  // ── Selective Output Format Validation (post-generation output guardrail) ──
  // Runs after groundedness verification/revision, only when the effective
  // user query explicitly asked for a LIST or TABLE — see rag/guardrails/
  // output/format/response-format.detector.ts's deterministic signal
  // groups. Most questions stay NATURAL_TEXT and never reach validation or
  // repair. Independent of ANSWER_VERIFICATION.ENABLED: format safety is a
  // separate concern from hallucination detection.
  OUTPUT_FORMAT_VALIDATION: {
    ENABLED: optional('OUTPUT_FORMAT_VALIDATION_ENABLED', 'true') === 'true',
    // One bounded repair attempt only — never an iterative repair loop.
    REPAIR_ENABLED: optional('OUTPUT_FORMAT_REPAIR_ENABLED', 'true') === 'true',
  },

  // ── Output PII Leakage Detection (post-generation output guardrail) ──────
  // Runs after groundedness verification/revision and after any format
  // repair, on the actual final answer text — see rag/guardrails/output/
  // pii/output-pii-leakage.guard.ts. Shares detection/sanitization rules
  // with the input PII guard via rag/guardrails/shared/pii/ — never a
  // second, drifted implementation.
  OUTPUT_PII_GUARD: {
    ENABLED: optional('OUTPUT_PII_GUARD_ENABLED', 'true') === 'true',
  },
} as const;

// One shared key would let a leaked access token be replayed as a refresh token.
if (env.NODE_ENV === 'production' && env.JWT.SECRET === env.JWT.REFRESH_SECRET) {
  throw new Error('JWT_SECRET and JWT_REFRESH_SECRET must be different values');
}
