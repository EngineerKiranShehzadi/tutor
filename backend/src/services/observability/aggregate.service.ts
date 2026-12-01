import { getTraces } from '@arizeai/phoenix-client/traces';
import { getSpans } from '@arizeai/phoenix-client/spans';
import { query } from '../../config/database';
import { env } from '../../config/env';
import { getPhoenixClient, phoenixProject, withPhoenixRetry } from './phoenix-client';
import { getPhoenixCapabilities, type PhoenixCapabilities } from './capabilities';
import { ObservabilityError, toObservabilityError } from './errors';
import { ExpiringMap } from '../../utils/expiring-map';
import { logger } from '../../utils/logger';
import { mapPhoenixSpan, extractTraceSummary } from './normalize';
import type { RawPhoenixSpan } from './normalize';
import { computeMemoryMetrics, computeZeroRetrievalMetric, computeFallbackMetrics, unavailableMetric } from './overview-metrics';
import { listTraceSummariesFromRequestLog } from './traces.service';
import { OBSERVABILITY_SCHEMA_VERSION } from '../../observability/types';
import type { DistributionResult, FallbackBreakdown, MemoryMetrics, MetricResult, OverviewMetrics, TelemetryCoverage, TraceSummary, ZeroRetrievalMetric } from './types';

export interface OverviewFilters {
  startTime?: string;
  endTime?: string;
  lectureId?: string;
  sessionId?: string;
  route?: string;
  status?: string;
  environment?: string;
}

// Hard cap on how many traces a single overview computation will pull into
// memory — bounded, documented aggregation rather than an unbounded scan.
// Combined with the short-lived cache below, this keeps overview requests
// cheap even on a busy project.
const OVERVIEW_TRACE_LIMIT = 500;

// Build the percentile value.
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

/**
 * The overview's totals, counted in SQL over every matching request.
 *
 * They used to be derived from the rows OVERVIEW_TRACE_LIMIT had already
 * fetched, so "Requests" printed 500 as soon as there were 500 or more: the
 * cap, shown as the total. Every figure resting on it was really "of the most
 * recent 500" with nothing saying so, and the Errors page put those counts
 * above a list that had no such cap.
 *
 * count(*) and percentile_cont do not care how many rows there are, so these
 * are the real numbers. The distributions further down still come from the
 * fetched sample, and now say so.
 */
interface LogTotalsRow {
  total: string; success_count: string; error_count: string;
  prompt_tokens: string; completion_tokens: string;
  avg_ms: number; min_ms: number; max_ms: number; p50: number; p95: number; p99: number;
  first_at: Date | null; last_at: Date | null;
}
interface ErrorCodeRow { error_code: string; n: string }
interface BucketRow {
  bucket: Date; request_count: string; avg_ms: number; p95_ms: number;
  prompt_tokens: string; completion_tokens: string; success_count: string; error_count: string;
}

const LOG_STATUS: Record<string, string> = { SUCCESS: 'SUCCESS', OK: 'SUCCESS', ERROR: 'ERROR' };
const LOG_INT_ID = /^\d{1,9}$/;

// The same base predicate the trace list uses, so the totals describe exactly
// the rows that list is able to show.
function overviewWhere(filters: OverviewFilters): { where: string; params: unknown[] } {
  const parts: string[] = ['exported_to_phoenix'];
  const params: unknown[] = [];
  // Build the param value.
  const param = (v: unknown): string => { params.push(v); return `$${params.length}`; };

  if (filters.startTime) parts.push(`created_at >= ${param(filters.startTime)}::timestamptz`);
  if (filters.endTime) parts.push(`created_at <= ${param(filters.endTime)}::timestamptz`);
  if (filters.lectureId) parts.push(LOG_INT_ID.test(filters.lectureId) ? `lecture_id = ${param(Number(filters.lectureId))}` : 'FALSE');
  if (filters.sessionId) parts.push(LOG_INT_ID.test(filters.sessionId) ? `session_id = ${param(Number(filters.sessionId))}` : 'FALSE');
  if (filters.route) parts.push(`route = ${param(filters.route)}`);
  if (filters.status) {
    const mapped = LOG_STATUS[filters.status.toUpperCase()];
    parts.push(mapped ? `status = ${param(mapped)}` : 'FALSE');
  }
  return { where: parts.join(' AND '), params };
}

// Load the totals from request log result.
async function totalsFromRequestLog(filters: OverviewFilters) {
  const { where, params } = overviewWhere(filters);

  const [totalsRes, errorsRes] = await Promise.all([
    query<LogTotalsRow>(`
      SELECT count(*)::text AS total,
             count(*) FILTER (WHERE status = 'SUCCESS')::text AS success_count,
             count(*) FILTER (WHERE status = 'ERROR')::text AS error_count,
             coalesce(sum(input_tokens), 0)::text AS prompt_tokens,
             coalesce(sum(output_tokens), 0)::text AS completion_tokens,
             coalesce(avg(total_ms), 0)::float8 AS avg_ms,
             coalesce(min(total_ms), 0)::float8 AS min_ms,
             coalesce(max(total_ms), 0)::float8 AS max_ms,
             coalesce(percentile_cont(0.5)  WITHIN GROUP (ORDER BY total_ms), 0)::float8 AS p50,
             coalesce(percentile_cont(0.95) WITHIN GROUP (ORDER BY total_ms), 0)::float8 AS p95,
             coalesce(percentile_cont(0.99) WITHIN GROUP (ORDER BY total_ms), 0)::float8 AS p99,
             min(created_at - make_interval(secs => total_ms::float8 / 1000)) AS first_at,
             max(created_at) AS last_at
        FROM rag_request_log
       WHERE ${where}`, params),
    query<ErrorCodeRow>(`
      SELECT error_code, count(*)::text AS n
        FROM rag_request_log
       WHERE ${where} AND error_code IS NOT NULL
       GROUP BY error_code
       ORDER BY count(*) DESC, error_code
       LIMIT 10`, params),
  ]);

  const t = totalsRes.rows[0];
  const total = Number(t?.total ?? 0);
  const firstAt = t?.first_at ? new Date(t.first_at) : null;
  const lastAt = t?.last_at ? new Date(t.last_at) : null;

  // The bucket width depends on how wide the range turns out to be, so the
  // series is a second round trip rather than a guess at the width.
  let timeSeries: OverviewMetrics['timeSeries'] = [];
  if (total > 0 && firstAt && lastAt) {
    const widthSec = bucketWidthMs(Math.max(1, lastAt.getTime() - firstAt.getTime())) / 1000;
    const seriesParams = [...params, widthSec];
    const w = `$${seriesParams.length}`;
    const { rows } = await query<BucketRow>(`
      SELECT to_timestamp(floor(extract(epoch FROM started_at)::float8 / ${w}::float8) * ${w}::float8) AS bucket,
             count(*)::text AS request_count,
             coalesce(avg(total_ms), 0)::float8 AS avg_ms,
             coalesce(percentile_cont(0.95) WITHIN GROUP (ORDER BY total_ms), 0)::float8 AS p95_ms,
             coalesce(sum(input_tokens), 0)::text AS prompt_tokens,
             coalesce(sum(output_tokens), 0)::text AS completion_tokens,
             count(*) FILTER (WHERE status = 'SUCCESS')::text AS success_count,
             count(*) FILTER (WHERE status = 'ERROR')::text AS error_count
        FROM (SELECT total_ms, input_tokens, output_tokens, status,
                     created_at - make_interval(secs => total_ms::float8 / 1000) AS started_at
                FROM rag_request_log
               WHERE ${where}) q
       GROUP BY 1
       ORDER BY 1`, seriesParams);
    timeSeries = rows.map(r => ({
      bucket: new Date(r.bucket).toISOString(),
      requestCount: Number(r.request_count),
      avgLatencyMs: r.avg_ms,
      p95LatencyMs: r.p95_ms,
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      successCount: Number(r.success_count),
      errorCount: Number(r.error_count),
    }));
  }

  return {
    total,
    successCount: Number(t?.success_count ?? 0),
    failedCount: Number(t?.error_count ?? 0),
    promptTokens: Number(t?.prompt_tokens ?? 0),
    completionTokens: Number(t?.completion_tokens ?? 0),
    latency: { avg: t?.avg_ms ?? 0, min: t?.min_ms ?? 0, max: t?.max_ms ?? 0, p50: t?.p50 ?? 0, p95: t?.p95 ?? 0, p99: t?.p99 ?? 0 },
    firstAt, lastAt,
    mostFrequentErrors: errorsRes.rows.map(r => ({ errorCode: r.error_code, count: Number(r.n) })),
    timeSeries,
  };
}

// Picks a bucket width so a chart never renders more than ~60 points
// regardless of the selected range — minute buckets for a short range,
// hour buckets for a day-scale range, day buckets beyond that.
function bucketWidthMs(rangeMs: number): number {
  const MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
  if (rangeMs <= 2 * HOUR) return MINUTE * 5;
  if (rangeMs <= 2 * DAY) return HOUR;
  return DAY;
}

// Build the time series.
function buildTimeSeries(traces: TraceSummary[]): OverviewMetrics['timeSeries'] {
  if (traces.length === 0) return [];
  const timestamps = traces.map(t => new Date(t.timestamp).getTime());
  const rangeMs = Math.max(1, Math.max(...timestamps) - Math.min(...timestamps));
  const width = bucketWidthMs(rangeMs);

  const buckets = new Map<number, TraceSummary[]>();
  for (const t of traces) {
    const bucketStart = Math.floor(new Date(t.timestamp).getTime() / width) * width;
    if (!buckets.has(bucketStart)) buckets.set(bucketStart, []);
    buckets.get(bucketStart)!.push(t);
  }

  return Array.from(buckets.entries())
    .sort(([a], [b]) => a - b)
    .map(([bucketStart, bucketTraces]) => {
      const lat = bucketTraces.map(t => t.durationMs).sort((a, b) => a - b);
      return {
        bucket: new Date(bucketStart).toISOString(),
        requestCount: bucketTraces.length,
        avgLatencyMs: lat.reduce((a, b) => a + b, 0) / lat.length,
        p95LatencyMs: percentile(lat, 95),
        promptTokens: bucketTraces.reduce((s, t) => s + (t.promptTokens ?? 0), 0),
        completionTokens: bucketTraces.reduce((s, t) => s + (t.completionTokens ?? 0), 0),
        successCount: bucketTraces.filter(t => t.status === 'SUCCESS' || t.status === 'OK').length,
        errorCount: bucketTraces.filter(t => t.status === 'ERROR').length,
      };
    });
}

// route/model/memory/zero-retrieval/fallback all live on span ATTRIBUTES
// (root span for route/memory/retrieval/fallback, LLM sub-spans for model)
// which getTraces({includeSpans:true})'s embedded span shape never carries
// (see types.ts's DistributionResult comment). getSpans DOES accept
// multiple trace IDs in one request, so rather than either (a) showing
// "unknown"/flat-zero for 100% of the data, or (b) firing one getSpans
// call per trace (a real N+1), or (c) firing a separate getSpans call per
// metric, this fetches full attribute-rich spans for a small, bounded,
// most-recent slice of the overview's traces in ONE batched request and
// derives every attribute-dependent metric from that same enriched result,
// clearly labeled as a sample when the overview window is larger than it.
const ENRICHMENT_SAMPLE_LIMIT = 100;
// Phoenix's server enforces its own hard cap on `limit` for GET .../spans —
// verified live: 1000 succeeds, 3000 returns 422 Unprocessable Content.
// If the sampled traces collectively carry more spans than this, later
// traces in the sample simply won't have a match in the response and are
// skipped (not guessed) — see the `!rawForTrace` check below, reflected
// honestly in the returned `sampleSize`.
const ENRICHMENT_SPAN_FETCH_LIMIT = 1000;

// Exported for test-observability-overview-metrics.ts: the traces.length===0
// and !caps.supportsSpanTraceIdFiltering branches below never touch the
// network, so they're directly unit-testable with synthetic
// TraceSummary[]/PhoenixCapabilities fixtures — no live Phoenix required.
export interface EnrichedOverviewMetrics {
  routeDistribution: DistributionResult;
  modelDistribution: DistributionResult;
  memory: MemoryMetrics;
  zeroRetrievalCount: ZeroRetrievalMetric;
  fallbackCount: MetricResult<number>;
  fallbackBreakdown: MetricResult<FallbackBreakdown>;
  telemetryCoverage: TelemetryCoverage;
}

const ZERO_COVERAGE: TelemetryCoverage = { totalTraces: 0, eligibleTraces: 0, legacyOrIncompleteTraces: 0 };

// Build the unavailable enriched metrics value.
export function unavailableEnrichedMetrics(reason: string): EnrichedOverviewMetrics {
  const dist: DistributionResult = { data: {}, available: false, sampled: false, sampleSize: 0, unavailableReason: reason };
  return {
    routeDistribution: dist,
    modelDistribution: { ...dist },
    memory: {
      hits: unavailableMetric(reason),
      misses: unavailableMetric(reason),
      lookupFailures: unavailableMetric(reason),
      notAttempted: unavailableMetric(reason),
      hitRate: unavailableMetric(reason),
    },
    zeroRetrievalCount: { ...unavailableMetric<number>(reason), attemptedCount: 0 },
    fallbackCount: unavailableMetric(reason),
    fallbackBreakdown: unavailableMetric(reason),
    telemetryCoverage: { ...ZERO_COVERAGE },
  };
}

// The same metrics, read straight off the request log.
//
// The Phoenix path below exists only because Phoenix's trace list carries no
// span attributes, so route, model and memory have to be recovered with a
// second, sampled span fetch. rag_request_log stores all three as columns, so
// when it is on there is nothing to sample and nothing to enrich: every figure
// covers the same rows the counts and the trace tables cover.
//
// retrievalCount is not a column on the log, so the zero-retrieval metric
// reports honestly that it had nothing to measure rather than reading the
// missing value as a zero.
export function enrichedMetricsFromLog(counted: TraceSummary[], totalCount?: number): EnrichedOverviewMetrics {
  // These read every row they are given, but they are only given the newest
  // OVERVIEW_TRACE_LIMIT. When that is fewer than the real total they are a
  // sample, and the charts say so rather than implying they cover everything.
  const isSample = totalCount !== undefined && counted.length < totalCount;
  const routeCounts: Record<string, number> = {};
  const modelCounts: Record<string, number> = {};
  for (const t of counted) {
    const routeKey = t.route ?? 'unknown';
    routeCounts[routeKey] = (routeCounts[routeKey] ?? 0) + 1;
    if (t.model) modelCounts[t.model] = (modelCounts[t.model] ?? 0) + 1;
  }

  const sampleSize = counted.length;
  const { count: fallbackCount, breakdown: fallbackBreakdown } = computeFallbackMetrics(counted, isSample, sampleSize);
  const eligibleTraces = counted.filter(t => t.schemaVersion === OBSERVABILITY_SCHEMA_VERSION).length;

  return {
    routeDistribution: { data: routeCounts, available: true, sampled: isSample, sampleSize },
    modelDistribution: { data: modelCounts, available: true, sampled: isSample, sampleSize },
    memory: computeMemoryMetrics(counted, isSample, sampleSize),
    zeroRetrievalCount: computeZeroRetrievalMetric(counted, isSample, sampleSize),
    fallbackCount,
    fallbackBreakdown,
    telemetryCoverage: {
      totalTraces: counted.length,
      eligibleTraces,
      legacyOrIncompleteTraces: counted.length - eligibleTraces,
    },
  };
}

// Compute the enriched overview metrics.
export async function computeEnrichedOverviewMetrics(
  traces: TraceSummary[],
  caps: PhoenixCapabilities
): Promise<EnrichedOverviewMetrics> {
  if (traces.length === 0) {
    // Genuinely no traces in the selected window — distinct from
    // "telemetry unavailable" (available stays true; every count is a real
    // zero, and the rate-shaped fields say plainly that there was nothing
    // to compute a rate from).
    const emptyDist: DistributionResult = { data: {}, available: true, sampled: false, sampleSize: 0 };
    // Build the zero value.
    const zero = (): MetricResult<number> => ({ value: 0, available: true, sampled: false, sampleSize: 0 });
    // Return the summary for a period without observations.
    const noObservations = (reason: string): MetricResult<number> => ({ value: null, available: true, sampled: false, sampleSize: 0, unavailableReason: reason });
    return {
      routeDistribution: emptyDist,
      modelDistribution: { ...emptyDist },
      memory: { hits: zero(), misses: zero(), lookupFailures: zero(), notAttempted: zero(), hitRate: noObservations('No traces in this period') },
      zeroRetrievalCount: { ...noObservations('No traces in this period'), attemptedCount: 0 },
      fallbackCount: zero(),
      fallbackBreakdown: { value: { retrieval: 0, emptySelectedChunks: 0, errorRecovery: 0, lectureUnavailable: 0, other: 0 }, available: true, sampled: false, sampleSize: 0 },
      telemetryCoverage: { ...ZERO_COVERAGE },
    };
  }

  if (!caps.supportsSpanTraceIdFiltering) {
    return unavailableEnrichedMetrics(
      caps.details.spanTraceIdFiltering?.state === 'unreachable'
        ? 'Phoenix is temporarily unreachable, so this metric could not be enriched this cycle.'
        : "This Phoenix server/client doesn't support filtering spans by trace ID, which this metric requires — Phoenix's trace summary response alone doesn't include span attributes."
    );
  }

  // `traces` is already sorted most-recent-first (getTraces was called with
  // sort: 'start_time', order: 'desc', and .filter() preserves order).
  const sampleTraces = traces.slice(0, ENRICHMENT_SAMPLE_LIMIT);
  const sampleTraceIds = sampleTraces.map(t => t.traceId);

  try {
    // The ONE batched Phoenix call every metric below is derived from —
    // see the module comment above for why this must never become N calls.
    const enrichResult = await withPhoenixRetry(() => getSpans({
      client: getPhoenixClient(),
      project: phoenixProject(),
      traceIds: sampleTraceIds,
      limit: ENRICHMENT_SPAN_FETCH_LIMIT,
    }));

    const rawSpans = enrichResult.spans as unknown as RawPhoenixSpan[];
    const byTrace = new Map<string, RawPhoenixSpan[]>();
    for (const raw of rawSpans) {
      const tid = raw.context?.trace_id;
      if (!tid) continue; // defensive — getSpans's full shape always carries context, unlike the embedded TraceSpanData shape
      if (!byTrace.has(tid)) byTrace.set(tid, []);
      byTrace.get(tid)!.push(raw);
    }

    const routeCounts: Record<string, number> = {};
    const modelCounts: Record<string, number> = {};
    const enrichedSummaries: TraceSummary[] = [];
    for (const traceId of sampleTraceIds) {
      const rawForTrace = byTrace.get(traceId);
      if (!rawForTrace || rawForTrace.length === 0) continue; // no spans came back for this trace this cycle — skip rather than guess
      const spans = rawForTrace.map(s => mapPhoenixSpan(s, traceId));
      const root = spans.find(s => !s.parentId) ?? spans[0];
      const summary = extractTraceSummary(traceId, root, spans);
      enrichedSummaries.push(summary);

      const routeKey = summary.route ?? 'unknown';
      routeCounts[routeKey] = (routeCounts[routeKey] ?? 0) + 1;

      for (const llm of spans.filter(s => s.kind === 'LLM')) {
        const modelKey = llm.model ?? 'unknown';
        modelCounts[modelKey] = (modelCounts[modelKey] ?? 0) + 1;
      }
    }

    const sampled = sampleTraceIds.length < traces.length;
    const sampleSize = enrichedSummaries.length;
    const { count: fallbackCount, breakdown: fallbackBreakdown } = computeFallbackMetrics(enrichedSummaries, sampled, sampleSize);
    const eligibleTraces = enrichedSummaries.filter(s => s.schemaVersion === OBSERVABILITY_SCHEMA_VERSION).length;
    const telemetryCoverage: TelemetryCoverage = {
      totalTraces: enrichedSummaries.length,
      eligibleTraces,
      legacyOrIncompleteTraces: enrichedSummaries.length - eligibleTraces,
    };

    return {
      routeDistribution: { data: routeCounts, available: true, sampled, sampleSize },
      modelDistribution: { data: modelCounts, available: true, sampled, sampleSize },
      memory: computeMemoryMetrics(enrichedSummaries, sampled, sampleSize),
      zeroRetrievalCount: computeZeroRetrievalMetric(enrichedSummaries, sampled, sampleSize),
      fallbackCount,
      fallbackBreakdown,
      telemetryCoverage,
    };
  } catch (err) {
    // A stable, classified reason — never the raw thrown message (A19).
    const e = toObservabilityError(err);
    logger.warn(`[OBSERVABILITY] overview enrichment failed: ${e.code}`);
    return unavailableEnrichedMetrics(`Enrichment request failed (${e.code}): ${e.message}`);
  }
}

// One entry per distinct filter combination; entries expire with the TTL and
// at most 100 are kept (A20).
export const overviewCache = new ExpiringMap<OverviewResult>(100);

export interface OverviewResult {
  metrics: OverviewMetrics;
  coveredTraceCount: number;
  truncated: boolean; // true if more traces existed in range than OVERVIEW_TRACE_LIMIT
}

// Compute the overview.
export async function computeOverview(filters: OverviewFilters): Promise<OverviewResult> {
  const cacheKey = JSON.stringify(filters);
  const cached = overviewCache.get(cacheKey);
  if (cached) return cached;

  const caps = await getPhoenixCapabilities();
  if (!caps.reachable) throw new ObservabilityError('PHOENIX_UNREACHABLE', 'Phoenix server is unreachable');
  if (!caps.supportsTraceListing) throw new ObservabilityError('PHOENIX_UNSUPPORTED_FEATURE', 'This Phoenix server version does not support trace listing');

  const result = await withPhoenixRetry(() => getTraces({
    client: getPhoenixClient(),
    project: phoenixProject(),
    startTime: filters.startTime ?? undefined,
    endTime: filters.endTime ?? undefined,
    sort: 'start_time',
    order: 'desc',
    limit: OVERVIEW_TRACE_LIMIT,
    includeSpans: true,
    sessionId: filters.sessionId ?? undefined,
  }));

  let traces: TraceSummary[] = result.traces.map(t => {
    const rawSpans = (t.spans ?? []) as unknown as RawPhoenixSpan[];
    const spans = rawSpans.map(s => mapPhoenixSpan(s, t.trace_id));
    const root = spans.find(s => !s.parentId) ?? spans[0] ?? null;
    return extractTraceSummary(t.trace_id, root, spans, {
      durationMs: new Date(t.end_time).getTime() - new Date(t.start_time).getTime(),
      timestamp: t.start_time,
      cumulativeTokens: { prompt: t.token_count_prompt ?? null, completion: t.token_count_completion ?? null, total: t.token_count_total ?? null },
    });
  });

  const allSpans = result.traces.flatMap(t => ((t.spans ?? []) as unknown as RawPhoenixSpan[]).map(s => mapPhoenixSpan(s, t.trace_id)));

  if (filters.lectureId) traces = traces.filter(t => t.lectureId === filters.lectureId);
  if (filters.route) traces = traces.filter(t => t.route === filters.route);
  if (filters.status) traces = traces.filter(t => t.status.toUpperCase() === filters.status!.toUpperCase());
  if (filters.environment) traces = traces.filter(t => t.environment === filters.environment);

  const includedTraceIds = new Set(traces.map(t => t.traceId));
  const spansInScope = allSpans.filter(s => includedTraceIds.has(s.traceId));

  // Two sources, each answering what only it can answer.
  //
  // `traces` (from Phoenix) stays the source for everything span-level: span
  // kinds, the slowest operations, and the enriched route / model / memory
  // metrics, none of which exist outside the tracing data.
  //
  // `counted` is the source for every "how many / how long" figure. With the
  // request log on, the trace tables on these pages read rag_request_log, so
  // the figures above them must be computed from the same rows. Phoenix keeps
  // its own, shorter history, and counting from it printed "Total requests: 1"
  // above a list of a hundred requests. `environment` is not a column on the
  // request log, so a filtered-by-environment overview keeps counting from
  // Phoenix rather than quietly ignoring the filter.
  const countFromLog = env.OBSERVABILITY.REQUEST_LOG_ENABLED && !filters.environment;
  const counted: TraceSummary[] = countFromLog
    ? await listTraceSummariesFromRequestLog({
        startTime: filters.startTime,
        endTime: filters.endTime,
        lectureId: filters.lectureId,
        sessionId: filters.sessionId,
        route: filters.route,
        status: filters.status,
        sort: 'start_time',
        order: 'desc',
      }, OVERVIEW_TRACE_LIMIT)
    : traces;

  // `counted` is at most OVERVIEW_TRACE_LIMIT rows and is now only a SAMPLE,
  // used for the route / model / memory breakdowns. Every count, rate,
  // latency and token figure comes from `totals`, which SQL computes over
  // every matching request however many there are.
  const totals = countFromLog ? await totalsFromRequestLog(filters) : null;

  const latencies = counted.map(t => t.durationMs).sort((a, b) => a - b);
  const totalCount = totals ? totals.total : counted.length;
  const successCount = totals ? totals.successCount : counted.filter(t => t.status === 'SUCCESS' || t.status === 'OK').length;
  const failedCount = totals ? totals.failedCount : counted.filter(t => t.status === 'ERROR').length;

  const llmSpans = spansInScope.filter(s => s.kind === 'LLM');
  const retrievalSpans = spansInScope.filter(s => s.kind === 'RETRIEVER');
  const rerankerSpans = spansInScope.filter(s => s.kind === 'RERANKER');

  // Memory hit/miss, zero-retrieval, and fallback all read attributes
  // (memoryResult/candidateCount/notFoundReason) that only exist on the
  // enriched (getSpans-fetched) span shape — `traces` here is built from
  // getTraces({includeSpans:true}), whose embedded spans carry NO
  // attributes at all (see RawPhoenixSpan's comment). Computing these from
  // `traces` directly would silently read every attribute as null/absent
  // and report flat zeroes for 100% of the data — the exact bug this task
  // fixes. They're computed below from computeEnrichedOverviewMetrics's
  // single batched getSpans() result instead, same as route/model.

  const totalPromptTokens = counted.reduce((s, t) => s + (t.promptTokens ?? 0), 0);
  const totalCompletionTokens = counted.reduce((s, t) => s + (t.completionTokens ?? 0), 0);
  const totalTokens = counted.reduce((s, t) => s + (t.totalTokens ?? 0), 0);

  // Count the by.
  const countBy = <T,>(items: T[], key: (item: T) => string | null): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const item of items) {
      const k = key(item) ?? 'unknown';
      out[k] = (out[k] ?? 0) + 1;
    }
    return out;
  };

  const spanDurationByName = new Map<string, number[]>();
  for (const s of spansInScope) {
    if (!spanDurationByName.has(s.name)) spanDurationByName.set(s.name, []);
    spanDurationByName.get(s.name)!.push(s.durationMs);
  }
  const slowestOperations = Array.from(spanDurationByName.entries())
    .map(([name, durations]) => ({ name, avgDurationMs: durations.reduce((a, b) => a + b, 0) / durations.length, count: durations.length }))
    .sort((a, b) => b.avgDurationMs - a.avgDurationMs)
    .slice(0, 10);

  const errorCounts = new Map<string, number>();
  for (const t of counted) {
    if (t.errorCode) errorCounts.set(t.errorCode, (errorCounts.get(t.errorCode) ?? 0) + 1);
  }
  const mostFrequentErrors = totals ? totals.mostFrequentErrors : Array.from(errorCounts.entries())
    .map(([errorCode, count]) => ({ errorCode, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  const { routeDistribution, modelDistribution, memory, zeroRetrievalCount, fallbackCount, fallbackBreakdown, telemetryCoverage } =
    countFromLog ? enrichedMetricsFromLog(counted, totals?.total) : await computeEnrichedOverviewMetrics(traces, caps);

  const metrics: OverviewMetrics = {
    // The range is now the real first and last request, not the oldest and
    // newest of the 500 that happened to be fetched.
    range: {
      startTime: filters.startTime ?? totals?.firstAt?.toISOString() ?? counted[counted.length - 1]?.timestamp ?? new Date(0).toISOString(),
      endTime: filters.endTime ?? totals?.lastAt?.toISOString() ?? counted[0]?.timestamp ?? new Date().toISOString(),
    },
    totalTraces: totalCount,
    successfulTraces: successCount,
    failedTraces: failedCount,
    successRate: totalCount > 0 ? successCount / totalCount : 0,
    errorRate: totalCount > 0 ? failedCount / totalCount : 0,
    // percentile_cont interpolates between rows where the JS helper picked
    // the nearest one, so these move slightly, and they are now over every
    // request rather than the newest 500.
    latencyMs: totals ? {
      avg: totals.latency.avg,
      median: totals.latency.p50,
      p90: totals.latency.p95,
      p95: totals.latency.p95,
      p99: totals.latency.p99,
      min: totals.latency.min,
      max: totals.latency.max,
    } : {
      avg: latencies.length > 0 ? latencies.reduce((a, b) => a + b, 0) / latencies.length : 0,
      median: percentile(latencies, 50),
      p90: percentile(latencies, 90),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99),
      min: latencies[0] ?? 0,
      max: latencies[latencies.length - 1] ?? 0,
    },
    totalSpans: spansInScope.length,
    avgSpansPerTrace: traces.length > 0 ? spansInScope.length / traces.length : 0,
    tokens: {
      prompt: totals ? totals.promptTokens : totalPromptTokens,
      completion: totals ? totals.completionTokens : totalCompletionTokens,
      total: totals ? totals.promptTokens + totals.completionTokens : totalTokens,
      avgPerRequest: totalCount > 0 ? (totals ? totals.promptTokens + totals.completionTokens : totalTokens) / totalCount : 0,
    },
    llmCallCount: llmSpans.length,
    retrievalCallCount: retrievalSpans.length,
    rerankerCallCount: rerankerSpans.length,
    memory,
    zeroRetrievalCount,
    fallbackCount,
    fallbackBreakdown,
    telemetryCoverage,
    routeDistribution,
    statusDistribution: totals ? { SUCCESS: successCount, ERROR: failedCount } : countBy(counted, t => t.status),
    spanKindDistribution: countBy(spansInScope, s => s.kind),
    modelDistribution,
    slowestOperations,
    mostFrequentErrors,
    timeSeries: totals ? totals.timeSeries : buildTimeSeries(counted),
  };

  const value: OverviewResult = {
    metrics,
    coveredTraceCount: totalCount,
    // Now means "the breakdowns below are from a sample", not "the counts are
    // short". The counts cannot be short any more.
    truncated: totals ? counted.length < totals.total : result.traces.length >= OVERVIEW_TRACE_LIMIT,
  };
  overviewCache.set(cacheKey, value, env.OBSERVABILITY.PHOENIX_OVERVIEW_CACHE_TTL_MS);
  return value;
}
