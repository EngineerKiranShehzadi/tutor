/**
 * capture-rag-predictions.ts — live retrieval capture for the golden benchmark.
 *
 * Reads a reviewed/approved gold.json (the SAME shape backend/evaluation/
 * golden-evaluator.cjs validates) and, for each case, runs the real retrieval
 * pipeline against the case's PINNED dataset version, then writes a
 * predictions.json the deterministic evaluator can score — with no manual
 * ranking entry.
 *
 * It is the committed capture adapter the project audit found missing. It does
 * NOT touch the live chat path, does NOT change any table, and reuses the exact
 * production retrieval/rerank functions (never a re-implementation), so the
 * captured numbers reflect what students actually get.
 *
 * Five ranked-ID stages are captured per case:
 *   1. vectorIds          — raw vector ranking (cosine, separate explicit run)
 *   2. hybridIds          — vector+FTS fused pool BEFORE reranking (reranker input)
 *   3. dedupSelectionIds  — reranked pool after answer-dedup + relevance floor,
 *                           BEFORE the context budget (the new, optional stage)
 *   4. rerankedIds        — full reranker ranking of the whole pool
 *   5. finalContextIds    — the <=5 chunks actually eligible for answer context
 *
 * Raw-vector and hybrid are measured as SEPARATE executions, so the deployed
 * hybrid path is never mislabelled as a raw-vector run.
 *
 * Out of scope here (kept deterministic / explicit on purpose):
 *   - citationChunkIds / answerCorrect / grounding come from a human review
 *     (and optionally answer generation); this script leaves citationChunkIds
 *     empty and all human verdicts UNREVIEWED. The evaluator excludes
 *     UNREVIEWED, so nothing is silently scored as a pass.
 *   - Phoenix mirroring and the admin run-record write are later stages.
 *
 * Usage:
 *   ts-node --transpile-only src/scripts/capture-rag-predictions.ts \
 *     <gold.json> <out-predictions.json> [--candidate-limit=15] [--final-context=5]
 *
 * Live dependencies: Postgres, the configured embedding provider and the
 * configured reranker. A per-case failure is recorded on that case (empty
 * stage lists + captureError) and the run continues; it never aborts the file.
 */
import { readFileSync, writeFileSync } from 'fs';
import pool from '../config/database';
import { EMBEDDING_MODEL_VERSION } from '../services/retrieval/embedding.service';
import { DEFAULT_MIN_RERANK_SCORE, RERANKER_MODEL_VERSION } from '../services/retrieval/rerank.service';
import {
  captureRagCase, DEFAULT_CANDIDATE_LIMIT, DEFAULT_FINAL_CONTEXT,
  type GoldCase, type JudgeResult, type PredictionCase,
} from '../services/evaluation/rag-benchmark-capture.service';
import { judgeLlm, JUDGE_MODEL } from './live-llm';
import { env } from '../config/env';
import { logger } from '../utils/logger';

// Bump when the judge prompts below change, so stored judge results stay
// comparable only within the same prompt version.
const JUDGE_PROMPT_VERSION = 'v1';

// Optional LLM-as-judge. Output is an AID stored SEPARATELY from human
// verdicts — it never becomes a gold label and never gates approval/release.
async function judgeOne(prompt: string): Promise<JudgeResult['grounded']> {
  try {
    return (await judgeLlm(prompt)).trim().toUpperCase().startsWith('PASS') ? 'PASS' : 'FAIL';
  } catch {
    return 'UNKNOWN';
  }
}

async function judgeAnswer(question: string, answer: string, context: string, reference?: string): Promise<JudgeResult> {
  const grounded = await judgeOne(
    `You check whether an AI tutor's ANSWER is fully supported by the provided CONTEXT.\n` +
    `Reply with exactly PASS if every claim in the answer is supported by the context, or FAIL otherwise.\n\n` +
    `CONTEXT:\n${context.slice(0, 6000)}\n\nANSWER:\n${answer.slice(0, 3000)}\n\nVerdict (PASS or FAIL):`
  );
  const answerCorrect = reference && reference.trim()
    ? await judgeOne(
        `Compare an AI tutor's ANSWER to the REFERENCE answer for the same QUESTION.\n` +
        `Reply with exactly PASS if the answer is factually consistent with the reference, or FAIL otherwise.\n\n` +
        `QUESTION:\n${question.slice(0, 1000)}\n\nREFERENCE:\n${reference.slice(0, 3000)}\n\nANSWER:\n${answer.slice(0, 3000)}\n\nVerdict (PASS or FAIL):`)
    : 'UNKNOWN';
  return { answerCorrect, grounded, model: JUDGE_MODEL, promptVersion: JUDGE_PROMPT_VERSION };
}

const flag = (name: string): boolean => process.argv.includes(`--${name}`);

const parseArg = (name: string, fallback: number): number => {
  const hit = process.argv.find(a => a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const v = Number(hit.split('=')[1]);
  if (!Number.isInteger(v) || v < 1) throw new Error(`--${name} must be a positive integer`);
  return v;
};

function loadGold(path: string): GoldCase[] {
  let doc: unknown;
  try { doc = JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { throw new Error(`Cannot read/parse gold file "${path}": ${(e as Error).message}`); }
  const d = doc as { schemaVersion?: number; cases?: unknown };
  if (d?.schemaVersion !== 1 || !Array.isArray(d.cases) || d.cases.length === 0) {
    throw new Error('Gold file must be {"schemaVersion":1,"cases":[...]} with at least one case');
  }
  for (const c of d.cases as GoldCase[]) {
    if (!c || typeof c.id !== 'string' || !Number.isInteger(c.lectureId) || !Number.isInteger(c.datasetVersionId)) {
      throw new Error(`Gold case is missing id / lectureId / datasetVersionId: ${JSON.stringify(c)?.slice(0, 120)}`);
    }
    // Only reviewed cases may be captured as benchmark truth (prompt decision 6).
    if (c.reviewed !== true || typeof c.reviewedBy !== 'string' || !c.reviewedBy.trim()) {
      throw new Error(`Gold case ${c.id} is not human-reviewed (reviewed:true + reviewedBy required)`);
    }
  }
  return d.cases as GoldCase[];
}

async function main(): Promise<void> {
  const [goldPath, outPath] = process.argv.slice(2).filter(a => !a.startsWith('--'));
  if (!goldPath || !outPath) {
    throw new Error('Usage: capture-rag-predictions.ts <gold.json> <out-predictions.json> [--candidate-limit=15] [--final-context=5]');
  }
  const candidateLimit = parseArg('candidate-limit', DEFAULT_CANDIDATE_LIMIT);
  const finalBudget = parseArg('final-context', DEFAULT_FINAL_CONTEXT);
  const withJudge = flag('judge');
  const withAnswer = flag('answer') || withJudge; // the judge needs an answer to judge
  const gold = loadGold(goldPath);

  logger.info(`[CAPTURE] ${gold.length} case(s) · candidateLimit=${candidateLimit} finalContext=${finalBudget} answer=${withAnswer} judge=${withJudge} ` +
    `embedder=${EMBEDDING_MODEL_VERSION} reranker=${RERANKER_MODEL_VERSION} hybrid=${env.RETRIEVAL.HYBRID_SEARCH_ENABLED}`);

  const cases: PredictionCase[] = [];
  let errors = 0;
  for (const c of gold) {
    const pred = await captureRagCase(c, { candidateLimit, finalBudget, withAnswer, judgeAnswer: withJudge ? judgeAnswer : undefined });
    if (pred.captureError) {
      errors++;
      logger.warn(`[CAPTURE] case=${c.id} reason=CAPTURE_ERROR msg=${pred.captureError}`);
    }
    cases.push(pred);
    logger.info(`[CAPTURE] ${c.id}: vector=${pred.vectorIds.length} hybrid=${pred.hybridIds.length} ` +
      `reranked=${pred.rerankedIds.length} dedup=${pred.dedupSelectionIds.length} final=${pred.finalContextIds.length} ` +
      `refused=${pred.refused} ${pred.latencyMs}ms${pred.captureError ? ' ERROR' : ''}`);
  }

  // `meta` pins exactly what produced this capture so a run is reproducible and
  // never compared across mismatched configs. The evaluator ignores unknown
  // top-level keys, so this does not affect scoring.
  const out = {
    schemaVersion: 1,
    meta: {
      capturedAt: new Date().toISOString(),
      candidateLimit, finalContextBudget: finalBudget,
      answerCaptured: withAnswer,
      judgeApplied: withJudge,
      ...(withJudge ? { judgeModel: JUDGE_MODEL, judgePromptVersion: JUDGE_PROMPT_VERSION } : {}),
      embeddingModelVersion: EMBEDDING_MODEL_VERSION,
      rerankerModelVersion: RERANKER_MODEL_VERSION,
      rerankMinScore: DEFAULT_MIN_RERANK_SCORE,
      hybridSearchEnabled: env.RETRIEVAL.HYBRID_SEARCH_ENABLED,
      rrfK: env.RETRIEVAL.RRF_K,
      caseCount: cases.length,
      captureErrors: errors,
    },
    cases,
  };
  // wx: never overwrite an existing capture; 0600: predictions can carry chunk IDs.
  writeFileSync(outPath, JSON.stringify(out, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  logger.info(`[CAPTURE] wrote ${cases.length} prediction(s) → ${outPath}${errors ? ` (${errors} with capture errors)` : ''}`);
  logger.info('[CAPTURE] Next: human-review citations/correctness, then score with evaluation/golden-evaluator.cjs');
}

// Providers keep HTTP keep-alive sockets open, which can hold the event loop
// after the work is done; exit explicitly once the pool is closed.
main()
  .then(async () => { await pool.end().catch(() => {}); process.exit(0); })
  .catch(async err => { logger.error(`[CAPTURE] ${(err as Error).message}`); await pool.end().catch(() => {}); process.exit(1); });
