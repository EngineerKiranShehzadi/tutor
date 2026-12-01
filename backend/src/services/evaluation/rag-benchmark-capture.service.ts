import { generateEmbedding, EMBEDDING_MODEL_VERSION } from '../retrieval/embedding.service';
import { searchChunkCandidates, searchChunksHybrid } from '../retrieval/vector-search.service';
import { rerankChunks, dedupeAndSelect, reorderForContext, DEFAULT_MIN_RERANK_SCORE, RERANKER_MODEL_VERSION } from '../retrieval/rerank.service';
import { generateAnswer } from '../chat/answer-generation.service';
import { getLectureById } from '../courses/lecture.service';
import type { QnaChunk } from '../../types';

// Mirrors chat.service.ts's direct-path constants so the capture matches the
// deployed pipeline. Overridable from the CLI for controlled experiments.
export const DEFAULT_CANDIDATE_LIMIT = 15;
export const DEFAULT_FINAL_CONTEXT = 5;

type JudgeVerdict = 'PASS' | 'FAIL' | 'UNKNOWN';
export interface JudgeResult {
  answerCorrect: JudgeVerdict;
  grounded: JudgeVerdict;
  model: string;
  promptVersion: string;
}

export interface GoldCase {
  id: string;
  lectureId: number;
  datasetVersionId: number;
  question: string;
  category: string;
  answerable: boolean;
  expectedChunkIds: number[];
  expectedAnswer?: string; // reference answer, used by the optional judge only
  reviewed: boolean;
  reviewedBy: string;
}

export interface PredictionCase {
  id: string;
  lectureId: number;
  datasetVersionId: number;
  vectorIds: number[];
  hybridIds: number[];
  dedupSelectionIds: number[];
  rerankedIds: number[];
  finalContextIds: number[];
  citationChunkIds: number[];
  refused: boolean;
  latencyMs: number;
  human: { answerCorrect: 'UNREVIEWED'; grounded: 'UNREVIEWED'; citationValid: 'UNREVIEWED' };
  // Populated only with --answer; a human reviews these for correctness/grounding.
  answer?: string;
  // Populated only with --judge; an LLM aid kept SEPARATE from `human`.
  judge?: JudgeResult;
  captureError?: string;
}

interface CaptureOptions {
  candidateLimit?: number;
  finalBudget?: number;
  withAnswer?: boolean;
  judgeAnswer?: (question: string, answer: string, context: string, reference?: string) => Promise<JudgeResult>;
}

// Convert the row to the form used by the application.
const map = (chunks: QnaChunk[]): number[] => chunks.map(c => c.id);

const lectureTitleCache = new Map<number, string>();
// Load the lecture title result.
async function lectureTitle(lectureId: number): Promise<string> {
  const hit = lectureTitleCache.get(lectureId);
  if (hit !== undefined) return hit;
  const lec = await getLectureById(lectureId);
  const title = (lec as { title?: string })?.title ?? `Lecture ${lectureId}`;
  lectureTitleCache.set(lectureId, title);
  return title;
}

// Capture the RAG case.
export async function captureRagCase(
  c: GoldCase,
  { candidateLimit = DEFAULT_CANDIDATE_LIMIT, finalBudget = DEFAULT_FINAL_CONTEXT,
    withAnswer = false, judgeAnswer }: CaptureOptions = {},
): Promise<PredictionCase> {
  const base: PredictionCase = {
    id: c.id, lectureId: c.lectureId, datasetVersionId: c.datasetVersionId,
    vectorIds: [], hybridIds: [], dedupSelectionIds: [], rerankedIds: [], finalContextIds: [],
    citationChunkIds: [], refused: false, latencyMs: 0,
    human: { answerCorrect: 'UNREVIEWED', grounded: 'UNREVIEWED', citationValid: 'UNREVIEWED' },
  };
  const started = Date.now();
  try {
    const embedding = await generateEmbedding(c.question, true);

    // Stage 1 + 2 are SEPARATE explicit executions (raw vector vs hybrid).
    const [vectorRows, hybridPool] = await Promise.all([
      searchChunkCandidates(embedding, c.lectureId, candidateLimit, c.datasetVersionId),
      searchChunksHybrid(embedding, c.question, c.lectureId, candidateLimit, c.datasetVersionId),
    ]);
    base.vectorIds = map(vectorRows);
    base.hybridIds = map(hybridPool); // fused + context-expanded pool = the reranker's input

    if (hybridPool.length === 0) {
      base.refused = true; // nothing retrieved → same not-found outcome as the live path
      base.latencyMs = Date.now() - started;
      return base;
    }

    // Stage 4: full reranker ranking of the whole pool (not just the top N).
    const rankedAll = await rerankChunks(c.question, hybridPool, hybridPool.length);
    base.rerankedIds = map(rankedAll);

    // Stage 3: post-dedup selection = dedup + relevance floor over the WHOLE
    // ranked pool (budget set to the pool size so it is never the limiter).
    // Stage 5: final context = the same survivors capped to the context budget.
    // Both reuse the production dedupeAndSelect so the floor/dedup rules match.
    const { selected: survivors } = dedupeAndSelect(rankedAll, rankedAll.length, DEFAULT_MIN_RERANK_SCORE);
    base.dedupSelectionIds = map(survivors);
    const finalChunks = survivors.slice(0, finalBudget);
    base.finalContextIds = map(finalChunks);
    base.refused = base.finalContextIds.length === 0; // all below floor → not-found

    // --answer: generate the grounded answer exactly as production does
    // (reordered context) and record the final-context chunks as citations.
    if (withAnswer && finalChunks.length > 0) {
      const title = await lectureTitle(c.lectureId);
      base.answer = await generateAnswer(c.question, reorderForContext(finalChunks), title);
      base.citationChunkIds = [...base.finalContextIds];

      // Optional judge — an aid, recorded separately from `human` verdicts.
      if (judgeAnswer) {
        const context = finalChunks.map(ch => ch.chunk_text).join('\n\n');
        base.judge = await judgeAnswer(c.question, base.answer, context, c.expectedAnswer);
      }
    }
  } catch (err) {
    base.captureError = String((err as Error)?.message ?? 'capture failed').slice(0, 300);
  }
  base.latencyMs = Date.now() - started;
  return base;
}
