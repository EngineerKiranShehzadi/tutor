import { createHash } from 'crypto';
import { query } from '../../config/database';
import { env } from '../../config/env';
import { AppError } from '../../middleware/errorHandler';
import { validateVersion } from '../datasets/dataset-version.service';
import { EMBEDDING_MODEL_VERSION } from '../retrieval/embedding.service';
import { exportApprovedGold } from './golden-case.service';
import {
  captureRagCase, DEFAULT_CANDIDATE_LIMIT, DEFAULT_FINAL_CONTEXT, type PredictionCase,
} from './rag-benchmark-capture.service';
import { liveBenchmarkCoverageIssue, saveRagBenchmark } from './rag-benchmark-report.service';
import { DEFAULT_MIN_RERANK_SCORE, RERANKER_MODEL_VERSION } from '../retrieval/rerank.service';
import { logger } from '../../utils/logger';

// Read the scope.
async function getScope(lectureId: number, datasetVersionId: number) {
  if (![lectureId, datasetVersionId].every(id => Number.isInteger(id) && id > 0 && id <= 2_147_483_647)) {
    throw new AppError('Invalid lecture or dataset version ID', 400);
  }
  const { rows: [scope] } = await query<{ title: string; version_no: number; status: string }>(
    `SELECT l.title, v.version_no, v.status
       FROM dataset_versions v JOIN lectures l ON l.id = v.lecture_id
      WHERE v.id = $1 AND v.lecture_id = $2 AND v.material_kind = 'DATASET'`,
    [datasetVersionId, lectureId],
  );
  if (!scope) throw new AppError('Dataset version does not belong to this lecture', 404);
  return scope;
}

// Check whether the value matches the retained condition.
function isRetained(status: string) {
  return status === 'ACTIVE' || status === 'SUPERSEDED';
}

function evaluationIssue(caseCount: number, status: string): string | null {
  return liveBenchmarkCoverageIssue(caseCount)
    ?? (isRetained(status) ? null : 'Live evaluation requires an active or retained previous dataset version.');
}

export async function listApprovedGoldenBenchmarks() {
  const { rows } = await query<{
    lectureId: number; title: string; datasetVersionId: number; versionNo: number; status: string;
    caseCount: number; answerable: number; unsupported: number;
  }>(
    `SELECT l.id AS "lectureId", l.title, v.id AS "datasetVersionId", v.version_no AS "versionNo",
            v.status, count(*)::int AS "caseCount",
            count(*) FILTER (WHERE g.answerable)::int AS answerable,
            count(*) FILTER (WHERE NOT g.answerable)::int AS unsupported
       FROM golden_benchmark_cases g
       JOIN dataset_versions v ON v.id = g.dataset_version_id AND v.lecture_id = g.lecture_id
       JOIN lectures l ON l.id = v.lecture_id
      WHERE g.review_status = 'APPROVED' AND v.material_kind = 'DATASET'
      GROUP BY l.id, v.id
      ORDER BY l.title, l.id, v.version_no DESC`,
  );
  return rows.map(row => ({ ...row, evaluationIssue: evaluationIssue(row.caseCount, row.status) }));
}

// Read the snapshot.
async function readSnapshot(lectureId: number, datasetVersionId: number) {
  const scope = await getScope(lectureId, datasetVersionId);
  const gold = await exportApprovedGold(datasetVersionId);
  if (gold.cases.some(c => c.lectureId !== lectureId)) {
    throw new AppError('Approved cases contain a lecture outside the selected dataset scope', 409);
  }
  const goldJson = JSON.stringify(gold, null, 2);
  const fingerprint = createHash('sha256').update(goldJson).digest('hex');
  const caseCount = gold.cases.length;
  return { scope, gold, goldJson, fingerprint, caseCount, evaluationIssue: evaluationIssue(caseCount, scope.status) };
}

// Load the prepare golden benchmark result.
export async function prepareGoldenBenchmark(lectureId: number, datasetVersionId: number) {
  const { goldJson, fingerprint, caseCount, evaluationIssue } = await readSnapshot(lectureId, datasetVersionId);
  return { goldJson, fingerprint, caseCount, evaluationIssue };
}

// Run the golden benchmark.
export async function runGoldenBenchmark(
  adminId: string,
  lectureId: number,
  datasetVersionId: number,
  fingerprint: unknown,
  signal: AbortSignal,
  onProgress: (completed: number, total: number) => void,
) {
  if (fingerprint !== undefined && (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint))) {
    throw new AppError('Invalid evaluation fingerprint.', 400);
  }
  signal.throwIfAborted();
  const snapshot = await readSnapshot(lectureId, datasetVersionId);
  if (fingerprint !== undefined && snapshot.fingerprint !== fingerprint) {
    throw new AppError('The approved cases have changed. Generate a fresh gold.json in Golden Cases.', 409);
  }
  if (snapshot.evaluationIssue) throw new AppError(snapshot.evaluationIssue, 400);
  signal.throwIfAborted();
  const problems = await validateVersion(datasetVersionId);
  if (problems.length) {
    throw new AppError(`Dataset version is not ready for evaluation: ${problems[0]}`, 409);
  }

  const cases: PredictionCase[] = [];
  onProgress(0, snapshot.caseCount);
  for (const c of snapshot.gold.cases) {
    signal.throwIfAborted();
    const prediction = await captureRagCase(c);
    // A fully indexed corpus always returns a raw candidate. An empty vector
    // stage here indicates the pinned corpus became unavailable during capture.
    const captureFailed = prediction.captureError !== undefined;
    if (captureFailed || !prediction.vectorIds.length) {
      logger.warn(`[RAG BENCHMARK] lecture=${lectureId} version=${datasetVersionId} case=${c.id} reason=${captureFailed ? 'CAPTURE_ERROR' : 'NO_VECTOR_CANDIDATES'}`);
      throw new AppError(`Retrieval failed for case ${cases.length + 1}. Check the dataset and retrieval providers, then retry.`, 503);
    }
    cases.push(prediction);
    onProgress(cases.length, snapshot.caseCount);
  }

  const scope = await getScope(lectureId, datasetVersionId);
  if (!isRetained(scope.status)) {
    throw new AppError('This dataset version became unavailable during evaluation.', 409);
  }
  signal.throwIfAborted();
  const settings = {
    embeddingModelVersion: EMBEDDING_MODEL_VERSION,
    rerankerModelVersion: RERANKER_MODEL_VERSION,
    candidateLimit: DEFAULT_CANDIDATE_LIMIT,
    finalContextBudget: DEFAULT_FINAL_CONTEXT,
    rerankMinScore: DEFAULT_MIN_RERANK_SCORE,
    hybridSearchEnabled: env.RETRIEVAL.HYBRID_SEARCH_ENABLED,
    rrfK: env.RETRIEVAL.RRF_K,
  };
  const predictions = { schemaVersion: 1, meta: { ...settings, capturedAt: new Date().toISOString() }, cases };
  const suffix = ` · v${snapshot.scope.version_no} · Retrieval`;
  const label = (snapshot.scope.title.trim() || `Lecture ${lectureId}`).slice(0, 100 - suffix.length) + suffix;
  return saveRagBenchmark(adminId, label, snapshot.gold, predictions, settings);
}
