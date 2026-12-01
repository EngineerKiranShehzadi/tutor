import { query } from '../../config/database';
import { env } from '../../config/env';
import { composePhoenixTraceUrl, resolvePhoenixProjectId } from './phoenix-links';
import { NON_PROBLEM_VERIFIER_REASONS } from '../../rag/guardrails/output/answer-verification.types';

// Postgres-only reads over rag_request_log / lectures for the admin monitor
// dashboard. Deliberately independent of Phoenix. Never selects question or
// answer text (rag_request_log holds none).

export type MonitorWindow = '24h' | '7d' | '30d';

const WINDOW_INTERVAL: Record<MonitorWindow, string> = {
  '24h': '24 hours',
  '7d': '7 days',
  '30d': '30 days',
};

// Parse the window.
export const parseWindow = (v: unknown): MonitorWindow =>
  v === '7d' || v === '30d' ? v : '24h';

// Same four statuses as the 008 partial index and observability/sampling.ts.
export const ANSWERED_STATUSES = ['ANSWERED', 'MEMORY_HIT_ANSWERED', 'GREETING_ANSWERED', 'SUMMARY_ANSWERED'] as const;
const ANSWERED = `(${ANSWERED_STATUSES.map(s => `'${s}'`).join(', ')})`;
const VERIFIER_OK = `(${NON_PROBLEM_VERIFIER_REASONS.map(s => `'${s}'`).join(', ')})`;

/**
 * What counts as a problem worth showing an administrator.
 *
 * Wider than NON_PROBLEM_VERIFIER_REASONS, and deliberately so. That list is
 * also what decides which traces get sampled into Phoenix, where a corrected
 * answer is worth keeping for a developer to look at. On this page it is not
 * a problem: REVISED_AND_VERIFIED means the checker caught a weak answer, the
 * answer was rewritten, and the rewrite passed. That is the safety net doing
 * its job, and listing it under "what went wrong" filled the table with rows
 * reading "Answer was corrected, then passed the check" — which is not
 * something that went wrong.
 */
const VERIFIER_NOT_A_PROBLEM = [...NON_PROBLEM_VERIFIER_REASONS, 'REVISED_AND_VERIFIED'];
const VERIFIER_FINE = `(${VERIFIER_NOT_A_PROBLEM.map(s => `'${s}'`).join(', ')})`;

// Convert the value to a number.
const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

// Rates are 0..1; null (not 0) when there were no requests.
export const rate = (count: unknown, total: number): number | null => (total === 0 ? null : Number(count) / total);

/**
 * Hourly only for a single day. A week of hourly buckets is 168 of them, and
 * a course this size fills a handful, so the chart came out as a flat line
 * with a few spikes in it and no way to tell one day from the next.
 */
export const bucketUnit = (window: MonitorWindow): 'hour' | 'day' => (window === '24h' ? 'hour' : 'day');

export type AttentionReason = 'error' | 'not_answered' | 'verifier' | 'format' | 'slow';

// Mirrors the WHERE clause of getAttention. Like the SQL, a NULL
// response_status or NULL verification reason never counts as a problem, nor
// does a check that is switched off (NON_PROBLEM_VERIFIER_REASONS).
export function buildReasons(
  row: { status: string; responseStatus: string | null; answerVerificationReason: string | null; formatRepairRejected?: string | null; totalMs: number },
  slowMs: number
): AttentionReason[] {
  const reasons: AttentionReason[] = [];
  if (row.status === 'ERROR') reasons.push('error');
  if (row.responseStatus !== null && !(ANSWERED_STATUSES as readonly string[]).includes(row.responseStatus)) reasons.push('not_answered');
  if (row.answerVerificationReason !== null && !(NON_PROBLEM_VERIFIER_REASONS as readonly string[]).includes(row.answerVerificationReason)) reasons.push('verifier');
  // Asked for a list/table, got prose: the reformat was refused.
  if (row.formatRepairRejected) reasons.push('format');
  if (row.totalMs > slowMs) reasons.push('slow');
  return reasons;
}

// ── 1. Summary ───────────────────────────────────────────────────────

export interface PeriodSummary {
  totalRequests: number;
  answeredRate: number | null;
  notFoundRate: number | null;
  guardrailRejectedRate: number | null;
  errorRate: number | null;
  // The count itself. The page used to multiply the rate by the total and
  // round, which lands one off the truth often enough to matter when the
  // honest answer is "3 failed".
  errorCount: number;
  // Answers that took longer than OBSERVABILITY_SLOW_TRACE_MS, and that
  // threshold, so the page can say "3 of 25 took longer than 10 s" instead
  // of repeating "Slow" on every row of a table.
  slowCount: number;
  slowThresholdMs: number;
  p50Ms: number | null;
  p95Ms: number | null;
  totalCostUsd: number | null;
  tokens: { input: number; output: number; total: number };
  // Fact questions answered without answer memory because PII was masked in them.
  memorySkippedForPii: number;
  // Questions that asked for a list or table and got prose: the reformat was refused.
  formatRepairsRefused: number;
}

// Summarize the period.
async function summarizePeriod(startOffset: string, endOffset: string): Promise<PeriodSummary> {
  // created_at in [now - startOffset, now - endOffset)
  const { rows } = await query<Record<string, unknown>>(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE response_status IN ${ANSWERED})::int AS answered,
            count(*) FILTER (WHERE response_status = 'NOT_FOUND')::int AS not_found,
            count(*) FILTER (WHERE response_status = 'GUARDRAIL_REJECTED')::int AS guardrail,
            count(*) FILTER (WHERE status = 'ERROR')::int AS errors,
            (percentile_cont(0.5)  WITHIN GROUP (ORDER BY total_ms))::float8 AS p50,
            (percentile_cont(0.95) WITHIN GROUP (ORDER BY total_ms))::float8 AS p95,
            sum(est_cost_usd)::float8 AS cost,
            coalesce(sum(input_tokens), 0)::float8 AS in_tokens,
            coalesce(sum(output_tokens), 0)::float8 AS out_tokens,
            count(*) FILTER (WHERE memory_skip_reason = 'PII_MASKED')::int AS memory_skipped_pii,
            count(*) FILTER (WHERE format_repair_rejected IS NOT NULL)::int AS format_refused,
            count(*) FILTER (WHERE total_ms > $3)::int AS slow
       FROM rag_request_log
      WHERE created_at >= now() - $1::interval
        AND created_at <  now() - $2::interval`,
    [startOffset, endOffset, env.OBSERVABILITY.SLOW_TRACE_MS]
  );
  const r = rows[0];
  const total = Number(r.total);
  const input = Number(r.in_tokens);
  const output = Number(r.out_tokens);
  return {
    totalRequests: total,
    answeredRate: rate(r.answered, total),
    notFoundRate: rate(r.not_found, total),
    guardrailRejectedRate: rate(r.guardrail, total),
    errorRate: rate(r.errors, total),
    errorCount: Number(r.errors),
    slowCount: Number(r.slow),
    slowThresholdMs: env.OBSERVABILITY.SLOW_TRACE_MS,
    p50Ms: num(r.p50),
    p95Ms: num(r.p95),
    totalCostUsd: num(r.cost),
    tokens: { input, output, total: input + output },
    memorySkippedForPii: Number(r.memory_skipped_pii),
    formatRepairsRefused: Number(r.format_refused),
  };
}

// Read the summary.
export async function getSummary(window: MonitorWindow): Promise<{ window: MonitorWindow; current: PeriodSummary; previous: PeriodSummary }> {
  const w = WINDOW_INTERVAL[window];
  const doubled = { '24h': '48 hours', '7d': '14 days', '30d': '60 days' }[window];
  const [current, previous] = await Promise.all([
    summarizePeriod(w, '0 seconds'),
    summarizePeriod(doubled, w),
  ]);
  return { window, current, previous };
}

// ── 2. Timeseries ────────────────────────────────────────────────────

export interface TimeseriesBucket {
  bucket: string;
  answered: number;
  notFound: number;
  errors: number;
  p95Ms: number;
}

// Read the timeseries.
export async function getTimeseries(window: MonitorWindow): Promise<{ window: MonitorWindow; bucketSize: 'hour' | 'day'; buckets: TimeseriesBucket[] }> {
  const unit = bucketUnit(window);
  // The series starts at the bucket containing (now - window) so every
  // bucket is whole; the data filter uses the same lower bound.
  const { rows } = await query<Record<string, unknown>>(
    `WITH series AS (
       SELECT generate_series(
                date_trunc($1, now() - $2::interval),
                date_trunc($1, now()),
                ('1 ' || $1)::interval
              ) AS bucket
     ), agg AS (
       SELECT date_trunc($1, created_at) AS bucket,
              count(*) FILTER (WHERE response_status IN ${ANSWERED})::int AS answered,
              count(*) FILTER (WHERE response_status = 'NOT_FOUND')::int AS not_found,
              count(*) FILTER (WHERE status = 'ERROR')::int AS errors,
              (percentile_cont(0.95) WITHIN GROUP (ORDER BY total_ms))::float8 AS p95
         FROM rag_request_log
        WHERE created_at >= date_trunc($1, now() - $2::interval)
        GROUP BY 1
     )
     SELECT to_char(s.bucket AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS bucket,
            coalesce(a.answered, 0) AS answered,
            coalesce(a.not_found, 0) AS not_found,
            coalesce(a.errors, 0) AS errors,
            coalesce(a.p95, 0) AS p95
       FROM series s LEFT JOIN agg a ON a.bucket = s.bucket
      ORDER BY s.bucket`,
    [unit, WINDOW_INTERVAL[window]]
  );
  return {
    window,
    bucketSize: unit,
    buckets: rows.map(r => ({
      bucket: String(r.bucket),
      answered: Number(r.answered),
      notFound: Number(r.not_found),
      errors: Number(r.errors),
      p95Ms: Number(r.p95),
    })),
  };
}

// ── 3. Attention ─────────────────────────────────────────────────────

export interface AttentionRow {
  traceId: string;
  createdAt: string;
  lectureId: number | null;
  lectureTitle: string | null;
  route: string | null;
  responseStatus: string | null;
  notFoundReason: string | null;
  errorCode: string | null;
  answerVerificationReason: string | null;
  formatRepairRejected: string | null;
  totalMs: number;
  exportedToPhoenix: boolean;
  reasons: AttentionReason[];
  // Filled by attachPhoenixLinks; getAttention itself is Postgres-only.
  phoenixTraceUrl: string | null;
}

// Adds the Phoenix UI link to rows that were exported. The Phoenix project is
// resolved once per call (cached across calls); never throws, so Phoenix being
// down just leaves phoenixTraceUrl null.
export async function attachPhoenixLinks(rows: AttentionRow[]): Promise<AttentionRow[]> {
  const publicUrl = env.OBSERVABILITY.PHOENIX_PUBLIC_URL;
  if (!publicUrl || !rows.some(r => r.exportedToPhoenix)) return rows;
  let projectId: string | null = null;
  try { projectId = await resolvePhoenixProjectId(); } catch { /* link stays null */ }
  return rows.map(r => ({
    ...r,
    phoenixTraceUrl: r.exportedToPhoenix ? composePhoenixTraceUrl(publicUrl, projectId, r.traceId) : null,
  }));
}

/**
 * The failures themselves, newest first.
 *
 * Two things were wrong with this list. It ignored the period, so a page set
 * to the last 24 hours listed failures from any date in the log. And it
 * listed anything slower than the threshold, which on a system whose typical
 * answer already takes longer than that meant every row said "Slow" and the
 * handful of real failures were lost among them.
 *
 * Being slow is now a count on the summary, not a row here. A row still
 * carries a "Slow" tag when it happens to be slow as well, because that is
 * useful context on a failure.
 */
export async function getAttention(
  limit: number, before: string | null, window: MonitorWindow
): Promise<{ rows: AttentionRow[]; nextBefore: string | null }> {
  // createdAt is rendered with microseconds so that passing it back as
  // `before` neither skips nor repeats rows (JS Dates stop at milliseconds).
  const { rows } = await query<Record<string, unknown>>(
    `SELECT r.trace_id, r.id, r.status,
            to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
            r.lecture_id, l.title AS lecture_title, r.route, r.response_status,
            r.not_found_reason, r.error_code, r.answer_verification_reason, r.format_repair_rejected,
            r.total_ms, r.exported_to_phoenix
       FROM rag_request_log r
       LEFT JOIN lectures l ON l.id = r.lecture_id
      WHERE (r.status = 'ERROR'
             OR r.response_status NOT IN ${ANSWERED}
             OR r.answer_verification_reason NOT IN ${VERIFIER_OK}
             OR r.format_repair_rejected IS NOT NULL)
        AND r.created_at >= now() - $3::interval
        AND ($1::timestamptz IS NULL OR r.created_at < $1::timestamptz)
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT $2`,
    [before, limit, WINDOW_INTERVAL[window]]
  );
  const slowMs = env.OBSERVABILITY.SLOW_TRACE_MS;
  const mapped: AttentionRow[] = rows.map(r => ({
    traceId: String(r.trace_id).trim(),
    createdAt: String(r.created_at),
    lectureId: num(r.lecture_id),
    lectureTitle: (r.lecture_title as string | null) ?? null,
    route: (r.route as string | null) ?? null,
    responseStatus: (r.response_status as string | null) ?? null,
    notFoundReason: (r.not_found_reason as string | null) ?? null,
    errorCode: (r.error_code as string | null) ?? null,
    answerVerificationReason: (r.answer_verification_reason as string | null) ?? null,
    formatRepairRejected: (r.format_repair_rejected as string | null) ?? null,
    totalMs: Number(r.total_ms),
    exportedToPhoenix: Boolean(r.exported_to_phoenix),
    phoenixTraceUrl: null,
    reasons: buildReasons({
      status: String(r.status),
      responseStatus: (r.response_status as string | null) ?? null,
      answerVerificationReason: (r.answer_verification_reason as string | null) ?? null,
      formatRepairRejected: (r.format_repair_rejected as string | null) ?? null,
      totalMs: Number(r.total_ms),
    }, slowMs),
  }));
  return { rows: mapped, nextBefore: mapped.length === limit ? mapped[mapped.length - 1].createdAt : null };
}

// ── 3b. Failures, grouped ────────────────────────────────────────────

export interface FailureGroup {
  responseStatus: string | null;
  notFoundReason: string | null;
  errorCode: string | null;
  answerVerificationReason: string | null;
  formatRepairRejected: string | null;
  errored: boolean;
  occurrences: number;
  lectures: number;
  lectureTitles: string[];
  lastAt: string;
}

/**
 * The same problem, once.
 *
 * A row for every failed request is how a quiet week produced fourteen rows
 * that said the same three things, each repeating the lecture title that was
 * already repeated above it. Error trackers solved this long ago by grouping
 * identical events and counting them, so the list is as long as the number
 * of distinct problems rather than the number of times they happened.
 */
export async function getFailureGroups(window: MonitorWindow): Promise<FailureGroup[]> {
  const { rows } = await query<Record<string, unknown>>(
    `SELECT r.response_status, r.not_found_reason, r.error_code,
            r.answer_verification_reason, r.format_repair_rejected,
            bool_or(r.status = 'ERROR') AS errored,
            count(*)::int AS occurrences,
            count(DISTINCT r.lecture_id)::int AS lectures,
            (array_agg(DISTINCT l.title) FILTER (WHERE l.title IS NOT NULL))[1:3] AS lecture_titles,
            to_char(max(r.created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_at
       FROM rag_request_log r
       LEFT JOIN lectures l ON l.id = r.lecture_id
      WHERE r.created_at >= now() - $1::interval
        AND (r.status = 'ERROR'
             OR r.response_status NOT IN ${ANSWERED}
             OR r.answer_verification_reason NOT IN ${VERIFIER_FINE}
             OR r.format_repair_rejected IS NOT NULL)
      GROUP BY r.response_status, r.not_found_reason, r.error_code,
               r.answer_verification_reason, r.format_repair_rejected
      ORDER BY occurrences DESC, last_at DESC
      LIMIT 20`,
    [WINDOW_INTERVAL[window]]
  );
  return rows.map(r => ({
    responseStatus: (r.response_status as string | null) ?? null,
    notFoundReason: (r.not_found_reason as string | null) ?? null,
    errorCode: (r.error_code as string | null) ?? null,
    answerVerificationReason: (r.answer_verification_reason as string | null) ?? null,
    formatRepairRejected: (r.format_repair_rejected as string | null) ?? null,
    errored: Boolean(r.errored),
    occurrences: Number(r.occurrences),
    lectures: Number(r.lectures),
    lectureTitles: (r.lecture_titles as string[] | null) ?? [],
    lastAt: String(r.last_at),
  }));
}

// ── 4. Lectures ──────────────────────────────────────────────────────

export interface LectureStats {
  lectureId: number;
  title: string;
  requests: number;
  answeredRate: number | null;
  notFoundRate: number | null;
  p50Ms: number | null;
}

// Read the lecture stats.
export async function getLectureStats(window: MonitorWindow): Promise<LectureStats[]> {
  const { rows } = await query<Record<string, unknown>>(
    `SELECT l.id AS lecture_id, l.title,
            count(*)::int AS requests,
            count(*) FILTER (WHERE r.response_status IN ${ANSWERED})::int AS answered,
            count(*) FILTER (WHERE r.response_status = 'NOT_FOUND')::int AS not_found,
            (percentile_cont(0.5) WITHIN GROUP (ORDER BY r.total_ms))::float8 AS p50
       FROM rag_request_log r
       JOIN lectures l ON l.id = r.lecture_id
      WHERE r.created_at >= now() - $1::interval
      GROUP BY l.id, l.title`,
    [WINDOW_INTERVAL[window]]
  );
  return rows
    .map(r => {
      const requests = Number(r.requests);
      return {
        lectureId: Number(r.lecture_id),
        title: String(r.title),
        requests,
        answeredRate: rate(r.answered, requests),
        notFoundRate: rate(r.not_found, requests),
        p50Ms: num(r.p50),
      };
    })
    .sort((a, b) => (b.notFoundRate ?? 0) - (a.notFoundRate ?? 0) || b.requests - a.requests);
}

// ── 5. Stages ────────────────────────────────────────────────────────

export interface StageStats { stage: string; p50Ms: number; p95Ms: number; count: number }

// Read the stage stats.
export async function getStageStats(window: MonitorWindow): Promise<StageStats[]> {
  const { rows } = await query<Record<string, unknown>>(
    `SELECT s.key AS stage,
            (percentile_cont(0.5)  WITHIN GROUP (ORDER BY s.value::float8))::float8 AS p50,
            (percentile_cont(0.95) WITHIN GROUP (ORDER BY s.value::float8))::float8 AS p95,
            count(*)::int AS count
       FROM rag_request_log r
      CROSS JOIN LATERAL jsonb_each_text(r.stage_ms) AS s(key, value)
      WHERE r.created_at >= now() - $1::interval
        AND jsonb_typeof(r.stage_ms) = 'object'
      GROUP BY s.key
      ORDER BY p95 DESC`,
    [WINDOW_INTERVAL[window]]
  );
  return rows.map(r => ({ stage: String(r.stage), p50Ms: Number(r.p50), p95Ms: Number(r.p95), count: Number(r.count) }));
}
