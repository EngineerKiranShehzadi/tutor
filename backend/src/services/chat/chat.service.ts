import { query } from '../../config/database';
import { effectiveTutoringMode, modeAwarePromptVersion, type TutoringMode } from '../tutoring/tutoring-mode.service';
import { getSocraticState, saveVerifiedSocraticTurn, type SocraticStage } from '../tutoring/socratic-state.service';
import { env } from '../../config/env';
import { AppError } from '../../middleware/errorHandler';
import { ChatHistoryEntry, QnaChunk, LectureAgentProfile } from '../../types';
import { getLectureById } from '../courses/lecture.service';
import { getLectureReadiness, LectureReadiness } from '../datasets/dataset-version.service';
import { getPlaybackTopicContext, type PlaybackPosition } from '../transcripts/lecture-transcript.service';
import { logger } from '../../utils/logger';
import { EMBEDDING_MODEL_VERSION } from '../retrieval/embedding.service';
import { RERANKER_MODEL_VERSION, DEFAULT_MIN_RERANK_SCORE } from '../retrieval/rerank.service';
import { SIMILARITY_THRESHOLD } from '../retrieval/vector-search.service';
import { ANSWER_PROMPT_VERSION, buildHistoryBlock } from './answer-generation.service';
import {
  CONCEPT_APPLICATION_CLARIFICATION, isConceptApplicationCandidate, isPlaybackExampleRequest, planConceptApplication,
  standaloneExampleApplication, type ConceptApplication,
} from '../tutoring/concept-application.service';
import { RequestTrace, recordTrace } from '../../observability/tracer';
import { ATTR } from '../../observability/otel-semconv';
import { isContentCaptureEnabled, truncateContent, logSafeText } from '../../observability/sanitize';
import type { FinishedTrace, NotFoundReason, SafeMetadata } from '../../observability/types';
import { OBSERVABILITY_SCHEMA_VERSION } from '../../observability/types';
import { runInputGuardrails, REJECTION_MESSAGE_BY_REASON } from '../../rag/guardrails/input/input-guardrail.service';
import type { InputGuardrailResult } from '../../rag/guardrails/input/input-guardrail.service';
import { decomposeQuery } from '../../rag/query-processing/decomposition/subquery-decomposition.service';
import type { SubqueryDecompositionResult } from '../../rag/query-processing/decomposition/subquery-decomposition.types';
import { retrieveForDecomposedQuery, classifyEmptyDecomposedResult, decomposedContextBudget, splitUncoveredAspects } from '../../rag/query-processing/retrieval/decomposed-retrieval.service';
import { runAdaptiveRetrieval } from '../../rag/query-processing/adaptive-retrieval/adaptive-retrieval.service';
import type { AdaptiveRetrievalParams } from '../../rag/query-processing/adaptive-retrieval/adaptive-retrieval.service';
import type { AdaptiveRetrievalResult } from '../../rag/query-processing/adaptive-retrieval/adaptive-retrieval.types';
import type { SubqueryRetrievalDeps } from '../../rag/query-processing/retrieval/decomposed-retrieval.service';
import {
  APPLICATION_UNVERIFIED_MESSAGE, runOutputGuardrail, VERIFICATION_UNAVAILABLE_MESSAGE,
} from '../../rag/guardrails/output/output-guardrail.service';
import { createPiiSafeStream } from '../../rag/guardrails/output/pii/streaming-pii-redactor';
import type { OutputGuardrailParams } from '../../rag/guardrails/output/output-guardrail.service';
import type { OutputGuardrailResult } from '../../rag/guardrails/output/answer-verification.types';
import type { ConversationTurn, AnswerStreamHandlers } from './answer-generation.service';
import type { DedupeResult } from '../retrieval/rerank.service';
import type { RetrievalQueryResult } from '../retrieval/query-rewriter.service';
import type { RouteClassification } from './query-router.service';
import type { SummarizeDeps, LectureSummaryResult } from '../courses/lecture-summary.service';
import type { MemoryLookupResult, WriteMemoryParams, LookupParams as MemoryLookupParams } from '../retrieval/rag-answer-memory.service';
import type { AgentProfileLookup } from '../courses/lecture-agent-profile.service';
import { isVideoSearchCandidate, type VideoRecommendationReply } from '../video-recommendations/video-recommendation.service';

// Exact-match fallback used by both "not found" paths below (zero vector
// candidates, and candidates that all fail the reranker relevance floor) so
// they can never drift apart.
export const LECTURE_NOT_FOUND_MESSAGE = 'I could not find this information in this lecture.';

// Injectable seam for tests only — production calls always fall through to
// the real, lazily-imported services below (defaults are only evaluated
// when a caller doesn't override them, so normal request handling still
// lazy-loads exactly as before).
// "MISSING_EMBEDDINGS: 2/5 chunk(s) of active version 7 ..." -> "MISSING_EMBEDDINGS 2/5".
// Keeps the code plus the n/total counts, drops the free-text and version ids.
export function compactReadinessReason(reason: string): string {
  const code = reason.split(':')[0].trim();
  const counts = /(\d+)\/(\d+)/.exec(reason);
  return counts ? `${code} ${counts[1]}/${counts[2]}` : code;
}

// The last `turns` prior exchanges (history is oldest-first), as the
// question/answer pairs the router, rewriter and answer prompt consume.
// slice(-0) would return everything, so 0 is handled explicitly.
export function selectHistoryTurns(
  history: Pick<ChatHistoryEntry, 'question' | 'answer'>[],
  turns: number
): { question: string; answer: string }[] {
  if (turns <= 0) return [];
  return history.slice(-turns).map(e => ({ question: e.question, answer: e.answer }));
}

export interface AskLectureAgentDeps {
  recommendVideos?:       (question: string, history: ConversationTurn[]) => Promise<VideoRecommendationReply | null>;
  runInputGuardrails?:     (question: string) => Promise<InputGuardrailResult>;
  generateEmbedding?:      (text: string, isQuery?: boolean) => Promise<number[]>;
  searchChunks?:           (embedding: number[], lectureId: number, limit: number, datasetVersionId?: number) => Promise<QnaChunk[]>;
  rerankChunks?:           (question: string, candidates: QnaChunk[], topN?: number) => Promise<QnaChunk[]>;
  dedupeAndSelect?:        (rankedChunks: QnaChunk[], desiredCount?: number, minRerankScore?: number) => DedupeResult;
  reorderForContext?:      (chunks: QnaChunk[]) => QnaChunk[];
  generateAnswer?:         (question: string, chunks: QnaChunk[], lectureTitle: string, history?: ConversationTurn[], uncoveredAspects?: string[], attempt?: number, stream?: AnswerStreamHandlers, agentProfile?: LectureAgentProfile | null, unavailableAspects?: string[], tutoringMode?: TutoringMode | null, socraticTurn?: {stage:SocraticStage;anchorQuestion:string}, application?: ConceptApplication) => Promise<string>;
  // Resolves the lecture's agent profile by lecture_id only (see
  // lecture-agent-profile.service.ts). Defaults to the real service.
  getAgentProfile?:        (lectureId: number) => Promise<AgentProfileLookup>;
  // Dataset readiness (active version fully embedded). Defaults to the real service.
  getLectureReadiness?:    (lectureId: number) => Promise<LectureReadiness>;
  resolveRetrievalQuery?:  (question: string, history: ConversationTurn[]) => Promise<RetrievalQueryResult>;
  classifyRoute?:          (question: string) => Promise<RouteClassification>;
  planConceptApplication?: typeof planConceptApplication;
  getPlaybackTopicContext?: typeof getPlaybackTopicContext;
  generateGreeting?:       (message: string, lectureTitle: string, history?: ConversationTurn[]) => Promise<string>;
  decomposeQuery?:         (effectiveQuery: string) => Promise<SubqueryDecompositionResult>;
  runAdaptiveRetrieval?:   (params: AdaptiveRetrievalParams, deps: SubqueryRetrievalDeps) => Promise<AdaptiveRetrievalResult>;
  runOutputGuardrail?:     (params: OutputGuardrailParams) => Promise<OutputGuardrailResult>;
  getAllLectureChunks?:    (lectureId: number, datasetVersionId?: number) => Promise<QnaChunk[]>;
  // Test-only: pin the request to this dataset version instead of resolving the active one.
  datasetVersionId?:       number | null;
  generateLectureSummary?: (chunks: QnaChunk[], lectureTitle: string, deps?: SummarizeDeps) => Promise<LectureSummaryResult>;
  lookupAnswerMemory?:     (params: MemoryLookupParams) => Promise<MemoryLookupResult>;
  writeAnswerMemory?:      (params: WriteMemoryParams) => Promise<void>;
  recordMemoryHit?:        (memoryId: number) => Promise<void>;
  // Test-only observability hook — called synchronously with the finished
  // trace right when the request completes. Production always falls
  // through to recordTrace (log + optional Phoenix export, fire-and-forget).
  onTraceComplete?:        (trace: FinishedTrace) => void | Promise<void>;
}

// Map the routing method.
function mapRoutingMethod(source: RouteClassification['source']): 'DETERMINISTIC_RULE' | 'LLM_CLASSIFIER' | 'SAFE_DEFAULT' {
  if (source === 'rule') return 'DETERMINISTIC_RULE';
  if (source === 'llm') return 'LLM_CLASSIFIER';
  return 'SAFE_DEFAULT';
}

// ── Shared SQL fragment ────────────────────────────────────────
const SOURCES_SQL = `COALESCE(
  (SELECT json_agg(json_build_object(
     'id', c.id, 'topic', c.topic, 'question', c.question,
     'start_time', c.start_time, 'end_time', c.end_time
   ))
   FROM lecture_qna_chunks c
   WHERE c.id = ANY(ch.source_chunk_ids)
  ), '[]'::json
) AS sources_detail`;

// ── SESSION CRUD ───────────────────────────────────────────────

export interface ChatSession {
  id:            number;
  title:         string;
  messageCount:  number;
  firstQuestion: string | null;
  createdAt:     string;
  updatedAt:     string;
}

// Create the chat session.
export const createChatSession = async (
  studentId: string,
  lectureId: number
): Promise<ChatSession> => {
  const { rows } = await query<{ id: number; title: string; created_at: Date; updated_at: Date }>(
    `INSERT INTO chat_sessions (student_id, lecture_id, title)
     VALUES ($1, $2, 'New Chat')
     RETURNING id, title, created_at, updated_at`,
    [studentId, lectureId]
  );
  const r = rows[0];
  logger.info(`[CHAT] 🆕 Created session #${r.id} for student ${studentId} lecture ${lectureId}`);
  return { id: r.id, title: r.title, messageCount: 0, firstQuestion: null, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString() };
};

// Read the chat sessions.
export const getChatSessions = async (
  studentId: string,
  lectureId: number
): Promise<ChatSession[]> => {
  const { rows } = await query<{
    id: number; title: string; created_at: Date; updated_at: Date;
    message_count: string; first_question: string | null;
  }>(
    `SELECT cs.id, cs.title, cs.created_at, cs.updated_at,
       COUNT(ch.id)::text  AS message_count,
       (SELECT ch2.question
        FROM chat_history ch2
        WHERE ch2.session_id = cs.id AND ch2.cleared_by_student = FALSE
        ORDER BY ch2.created_at ASC LIMIT 1) AS first_question
     FROM chat_sessions cs
     LEFT JOIN chat_history ch ON ch.session_id = cs.id AND ch.cleared_by_student = FALSE
     WHERE cs.student_id = $1 AND cs.lecture_id = $2
     GROUP BY cs.id
     ORDER BY cs.updated_at DESC`,
    [studentId, lectureId]
  );
  return rows.map(r => ({
    id:            r.id,
    title:         r.title,
    messageCount:  parseInt(r.message_count ?? '0', 10),
    firstQuestion: r.first_question ?? null,
    createdAt:     r.created_at.toISOString(),
    updatedAt:     r.updated_at.toISOString(),
  }));
};

// Read the session history.
export const getSessionHistory = async (
  studentId: string,
  sessionId: number
): Promise<ChatHistoryEntry[]> => {
  const { rows } = await query<ChatHistoryEntry>(
    `SELECT ch.*, ${SOURCES_SQL}
     FROM chat_history ch
     WHERE ch.session_id = $1 AND ch.student_id = $2 AND ch.cleared_by_student = FALSE
     ORDER BY ch.created_at ASC`,
    [sessionId, studentId]
  );
  return rows;
};

// Read the recent session history for prompt.
export const getRecentSessionHistoryForPrompt = async (
  studentId: string, sessionId: number, turns: number
): Promise<Pick<ChatHistoryEntry, 'question' | 'answer'>[]> => {
  if (turns <= 0) return [];
  const { rows } = await query<Pick<ChatHistoryEntry, 'question' | 'answer'>>(
    `SELECT question, answer
     FROM chat_history
     WHERE session_id = $1 AND student_id = $2 AND cleared_by_student = FALSE
     ORDER BY created_at DESC, id DESC
     LIMIT $3`,
    [sessionId, studentId, turns]
  );
  return rows.reverse();
};

// Delete the chat session.
export const deleteChatSession = async (
  studentId: string,
  sessionId: number
): Promise<boolean> => {
  await query(
    `UPDATE chat_history SET cleared_by_student = TRUE
     WHERE session_id = $1 AND student_id = $2`,
    [sessionId, studentId]
  );
  const { rowCount } = await query(
    `DELETE FROM chat_sessions WHERE id = $1 AND student_id = $2`,
    [sessionId, studentId]
  );
  logger.info(`[CHAT] 🗑️  Deleted session #${sessionId} for student ${studentId}`);
  return (rowCount ?? 0) > 0;
};

// Rename the chat session.
export const renameChatSession = async (
  studentId: string,
  sessionId: number,
  title: string
): Promise<boolean> => {
  const { rowCount } = await query(
    `UPDATE chat_sessions SET title = $3 WHERE id = $1 AND student_id = $2`,
    [sessionId, studentId, title]
  );
  logger.info(`[CHAT] ✏️  Renamed session #${sessionId} to "${title.slice(0, 40)}"`);
  return (rowCount ?? 0) > 0;
};

// Touch session updated_at and auto-title from first question
const touchSession = async (
  studentId: string,
  sessionId: number,
  question: string
): Promise<void> => {
  await query(
    `UPDATE chat_sessions
     SET updated_at = NOW(),
         title = CASE WHEN title = 'New Chat' THEN $3 ELSE title END
     WHERE id = $2 AND student_id = $1`,
    [studentId, sessionId, question.slice(0, 80)]
  );
};

// Save the chat entry.
// ── SAVE CHAT ENTRY ────────────────────────────────────────────
export const saveChatEntry = async (params: {
  studentId:      string;
  lectureId:      number;
  question:       string;
  answer:         string;
  sourceChunkIds: number[];
  sessionId:      number;
  traceId?:       string;
}): Promise<number> => {
  const { studentId, lectureId, question, answer, sourceChunkIds, sessionId, traceId } = params;

  const { rows } = await query<{ id: number }>(
    `INSERT INTO chat_history (student_id, lecture_id, question, answer, source_chunk_ids, session_id, trace_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [studentId, lectureId, question, answer, sourceChunkIds, sessionId, traceId ?? null]
  );
  logger.info(`[CHAT] ✅ Saved chat entry #${rows[0].id} for session #${sessionId}`);
  return rows[0].id;
};

// Ask the lecture agent.
// ── ASK LECTURE AGENT (orchestrator) ──────────────────────────
export const askLectureAgent = async (
  params: {
    studentId: string;
    lectureId: number;
    question:  string;
    sessionId: number;
    tutoringMode?: unknown;
    playback?: PlaybackPosition;
    // Optional live streaming of the grounded-answer draft (SSE endpoint).
    // Only the main generation step streams; greetings, summaries, memory
    // hits and guardrail fallbacks return their text via the final result.
    // The returned answer stays authoritative — the output guardrail may
    // revise or replace the streamed draft, so consumers must reconcile.
    stream?: AnswerStreamHandlers;
  },
  deps: AskLectureAgentDeps = {}
): Promise<{ answer: string; sources: QnaChunk[] }> => {
  const { studentId, lectureId, sessionId } = params;
  // Only server-approved enum values may affect the teaching prompt.
  const tutoringMode = effectiveTutoringMode(params.tutoringMode);
  // Reassigned once the input guardrail runs — from that point on, every
  // downstream stage (routing, persistence, logs, every LLM prompt, and the
  // embed/search/rerank calls) sees the guarded (possibly PII-sanitized) text.
  let question = params.question;

  const trace = new RequestTrace('ask-lecture-agent');
  const onTraceComplete = deps.onTraceComplete ?? recordTrace;
  trace.setAttributes({
    requestId: trace.traceId,
    lectureId,
    sessionId,
    studentId,
    // Declares which version of the custom-attribute contract this trace's
    // exporter guarantees (see OBSERVABILITY_SCHEMA_VERSION's doc comment).
    // Traces recorded before this attribute existed carry no such marker —
    // overview aggregation treats that absence as unknown coverage, never
    // as proof of any particular guarantee. Do not derive schema
    // compatibility from deploy/export time alone; this explicit marker is
    // the only authoritative signal.
    observabilitySchemaVersion: OBSERVABILITY_SCHEMA_VERSION,
    embeddingModelVersion: EMBEDDING_MODEL_VERSION,
    rerankerModelVersion: RERANKER_MODEL_VERSION,
    answerPromptVersion: ANSWER_PROMPT_VERSION,
    semanticMemoryEnabled: env.RAG_MEMORY.SEMANTIC_ENABLED,
    environment: env.NODE_ENV,
    // Deliberately NOT captured here — the raw question may still contain
    // PII the input guardrail hasn't sanitized yet. The (possibly
    // sanitized) INPUT_VALUE is set once the guardrail stage completes,
    // below.
  });
  // Tracks which stage is in flight so an unexpected thrown error can be
  // mapped to a safe not-found/failure reason code in the outer catch. Every
  // stage below sets it before it starts, so no failure reports 'unknown'.
  let currentStage = 'load-lecture';
  // Set when a stage reports a retrieval failure itself instead of throwing
  // from a DIRECT-path stage (see the decomposed zero-result branch). Wins
  // over the currentStage mapping in the outer catch.
  let retrievalFailureReason: NotFoundReason | undefined;

  // Idempotent: the first call records the request (one rag_request_log row,
  // one Phoenix trace); later calls are no-ops. The outer catch relies on this
  // to record any failure that escaped without a trace, exactly once.
  let traceFinished = false;
  // Finish the trace.
  const finishTrace = (status: 'SUCCESS' | 'ERROR', extra: SafeMetadata): void => {
    if (traceFinished) return;
    traceFinished = true;
    const finished = trace.end(status, extra);
    // try/catch AND .catch(): onTraceComplete may throw synchronously
    // (before ever returning a promise) or reject asynchronously — either
    // way, observability must never propagate into the caller.
    try {
      void Promise.resolve(onTraceComplete(finished)).catch(err =>
        logger.warn(`[OBSERVABILITY] onTraceComplete failed (non-fatal): ${(err as Error).message}`)
      );
    } catch (err) {
      logger.warn(`[OBSERVABILITY] onTraceComplete threw synchronously (non-fatal): ${(err as Error).message}`);
    }
  };

  // Registers `trace` as "the active trace" for this entire call chain
  // (including every nested service function called below, no matter how
  // many modules deep) — see RequestTrace.runAsActive()/getActiveTrace() in
  // tracer.ts. This is what lets withLlmDiagnostic() (llm/llm-observability.
  // service.ts) attach real nested LLM spans (router_call,
  // answer_call, prompt_injection_classifier_call, ...) under
  // whichever trace.span() is currently executing, without threading
  // `trace` through every function signature in the pipeline.
  return trace.runAsActive(() => runAskLectureAgent());

  // Run the ask lecture agent.
  async function runAskLectureAgent(): Promise<{ answer: string; sources: QnaChunk[] }> {
  try {
    // 1. Confirm lecture is READY
    currentStage = 'load-lecture';
    const lecture = await getLectureById(lectureId);
    if (lecture.status !== 'READY') {
      logger.warn(`[CHAT] ⚠️  Lecture #${lectureId} not READY (status=${lecture.status})`);
      finishTrace('ERROR', { responseStatus: 'LECTURE_NOT_READY' });
      throw new AppError('AI tutor is not ready for this lecture yet. Please wait for processing.', 400);
    }

    // 1b. Withdrawn from students. An archived lecture keeps its data and its
    // READY status, so the check above cannot catch it, and a student who still
    // has the page open would otherwise keep getting answers.
    if (lecture.archived_at) {
      logger.warn(`[CHAT] ⚠️  Lecture #${lectureId} is archived`);
      finishTrace('ERROR', { responseStatus: 'LECTURE_NOT_READY' });
      throw new AppError('This lecture is no longer available.', 400);
    }

    // 1-bis. Dataset readiness: an active version whose every chunk is embedded
    // with the current model. A lecture that is READY by status but fails this
    // would only ever answer "not found", so reject it as not ready instead.
    currentStage = 'check-dataset-readiness';
    const readiness = await (deps.getLectureReadiness ?? getLectureReadiness)(lectureId);
    if (!readiness.ready) {
      logger.warn(`[CHAT] ⚠️  Lecture #${lectureId} dataset not ready: ${readiness.reason}`);
      finishTrace('ERROR', { responseStatus: 'LECTURE_NOT_READY', notFoundReason: compactReadinessReason(readiness.reason) });
      throw new AppError('AI tutor is not ready for this lecture yet. Please wait for processing.', 400);
    }

    // 1a. Lecture agent profile — deterministic, selected by the validated
    // lectureId only (never by title, lecture number, or an LLM). Runs right
    // after the READY check and before the input guardrail so a lecture with
    // a missing or disabled agent is rejected before ANY other chat path
    // (greeting, summary, memory, retrieval, generation) can execute, and
    // before anything is written. There is deliberately no fallback to a
    // generic tutor: NOT_FOUND and INACTIVE are explicit errors, and a
    // database failure propagates (it is never reported as NOT_FOUND).
    currentStage = 'load-agent-profile';
    const getAgentProfile = deps.getAgentProfile ?? (await import('../courses/lecture-agent-profile.service')).getAgentProfileByLectureId;
    const agentLookup = await trace.span('load-agent-profile', () => getAgentProfile(lectureId), r => ({ agentProfileStatus: r.status }));
    if (agentLookup.status !== 'FOUND') {
      logger.warn(`[CHAT] ⚠️  Lecture #${lectureId} has no usable agent profile (status=${agentLookup.status})`);
      finishTrace('ERROR', { responseStatus: 'ERROR', failedStage: currentStage });
      throw new AppError(
        agentLookup.status === 'INACTIVE'
          ? 'The AI tutor for this lecture is currently unavailable. Please try again later or contact your course administrator.'
          : 'The AI tutor for this lecture has not been configured yet. Please contact your course administrator.',
        503
      );
    }
    const agentProfile: LectureAgentProfile = agentLookup.profile;
    if (agentProfile.lecture_id !== lectureId) {
      // Defence in depth: a profile for another lecture must never be used.
      throw new Error(`[AGENT-PROFILE] profile for lecture #${agentProfile.lecture_id} returned for lecture #${lectureId}`);
    }
    // Computed exactly once; the SAME value is passed to the answer-memory
    // exact lookup, its semantic lookup, and the memory write below, so an
    // agent-generated answer is never stored or matched under the generic
    // version (see getEffectiveAnswerPromptVersion).
    const answerPromptVersion = modeAwarePromptVersion((await import('../retrieval/rag-answer-memory.service')).getEffectiveAnswerPromptVersion(agentProfile), tutoringMode);

    // 1a-2. Chat session validation — the supplied sessionId must exist, belong
    // to THIS student, and have been created for THIS lecture. Runs before
    // the input guardrail (which may call an LLM) and before anything reads
    // history or writes a row, so a mismatched session can never pull
    // another lecture's conversation into this lecture's agent prompt, and a
    // student can never write into someone else's session. One generic
    // not-found error covers all three failure modes, so the response does
    // not reveal whether a session id exists or who owns it. A database
    // failure here propagates (it is never treated as a valid session).
    currentStage = 'validate-chat-session';
    const { rows: sessionRows } = await trace.span('validate-chat-session', () => query<{ ok: number }>(
      `SELECT 1 AS ok FROM chat_sessions WHERE id = $1 AND student_id = $2 AND lecture_id = $3`,
      [sessionId, studentId, lectureId]
    ), r => ({ sessionValid: r.rows.length > 0 }));
    if (sessionRows.length === 0) {
      logger.warn(`[CHAT] ⚠️  Rejected session #${sessionId}: not found for student/lecture #${lectureId}`);
      finishTrace('ERROR', { responseStatus: 'ERROR', failedStage: currentStage });
      throw new AppError('Chat session not found for this lecture. Please refresh the page and try again.', 404);
    }

    // 1b. Input Guardrail — runs before query-router.service.ts (see
    // rag/guardrails/input/input-guardrail.service.ts). ALLOW/SANITIZE
    // continue with the (possibly sanitized) text as `question` for every
    // stage below, including persistence; REJECT stops the request here,
    // before anything is written to the database or sent to any LLM.
    currentStage = 'input-guardrail';
    const runGuardrails = deps.runInputGuardrails ?? runInputGuardrails;
    const guardrailResult = await trace.span(
      'input-guardrail',
      () => runGuardrails(question),
      r => ({
        'guardrail.action': r.action,
        'guardrail.reason': r.reason ?? null,
        'guardrail.pii_detected': Boolean(r.metadata?.piiDetected),
        // Category labels only (e.g. "EMAIL,PHONE") — never the detected
        // values themselves. Comma-joined to fit SafeMetadata's flat
        // string|number|boolean shape, same convention as candidateIds/
        // selectedChunkIds elsewhere in this file.
        'guardrail.pii_categories': Array.isArray(r.metadata?.piiCategories) ? r.metadata.piiCategories.join(',') : null,
        'guardrail.injection_detection_method': (r.metadata?.injectionDetectionMethod as string | undefined) ?? null,
        'guardrail.injection_decision': (r.metadata?.injectionDecision as string | undefined) ?? null,
        'guardrail.llm_fallback_used': Boolean(r.metadata?.llmFallbackUsed),
      }),
      r => (r.action === 'REJECT' ? 'ERROR' : r.action === 'SANITIZE' ? 'FALLBACK' : 'SUCCESS')
    );
    trace.setAttributes({
      guardrailAction: guardrailResult.action,
      guardrailReason: guardrailResult.reason ?? null,
    });

    if (guardrailResult.action === 'REJECT') {
      logger.warn(`[CHAT] 🛡️  Input guardrail rejected question (reason=${guardrailResult.reason})`);
      finishTrace('SUCCESS', {
        responseStatus: 'GUARDRAIL_REJECTED',
        memoryResult: 'NOT_ATTEMPTED',
        guardrailReason: guardrailResult.reason,
      });
      const message = (guardrailResult.reason && REJECTION_MESSAGE_BY_REASON[guardrailResult.reason])
        || 'Your message could not be processed. Please rephrase your question.';
      throw new AppError(message, 400);
    }

    // Carry the guarded (possibly PII-sanitized) text forward — every stage
    // from here on, including the DB write immediately below, sees this
    // value instead of the raw original. That includes retrieval: the
    // embedding (OpenAI) and rerank (Voyage) calls are third-party services,
    // so the unmasked question must not reach them either.
    question = guardrailResult.sanitizedInput ?? question;
    // Answer memory is skipped for a question that had PII masked. The
    // masked text can't tell "What is +92 300 1234567?" from "What is
    // +92 321 7654321?" (both become "what is [phone]"), for the exact key and for the
    // embedding the semantic lookup compares, so one student's cached answer
    // would be replayed for a different question. Keying on the unmasked
    // text instead would store the raw value in rag_answer_memory.
    // Only the PII guard sanitizes, so SANITIZE means "PII was masked".
    const piiMasked = guardrailResult.action === 'SANITIZE';
    trace.setAttributes({
      ...(isContentCaptureEnabled() ? { [ATTR.INPUT_VALUE]: truncateContent(question, 500).value } : {}),
    });

    // Socratic state belongs to the authenticated lecture-specific chat session.
    // Read only after ownership + input guardrails. No cross-student/session mixing.
    const socraticState = tutoringMode === 'SOCRATIC'
      ? await getSocraticState(studentId, lectureId, sessionId) : null;

    // 2. Persist question for admin analytics before AI call
    currentStage = 'record-student-question';
    await query(
      'INSERT INTO student_questions (student_id, lecture_id, question) VALUES ($1, $2, $3)',
      [studentId, lectureId, question]
    );

    // Explicit requests for external learning videos are handled only after
    // lecture/session ownership and the existing input guardrails. They never
    // enter lecture retrieval, grounded-answer verification, answer memory or
    // Socratic progression. Both GraphQL and SSE use this same entry point.
    if (isVideoSearchCandidate(question)) {
      currentStage = 'load-video-request-history';
      const videoHistory = await trace.span('load-video-request-history', () =>
        getRecentSessionHistoryForPrompt(studentId, sessionId, env.CHAT.HISTORY_TURNS));
      currentStage = 'recommend-youtube-videos';
      const recommendVideos = deps.recommendVideos
        ?? (await import('../video-recommendations/video-recommendation.service')).getVideoRecommendations;
      const recommendation = await trace.span('recommend-youtube-videos', () => recommendVideos(question, videoHistory),
        result => ({ videoCount: result?.videoCount ?? 0, videoSearchStatus: result?.status ?? 'NOT_REQUESTED' }));
      if (recommendation) {
        const { answer } = recommendation;
        trace.setAttributes({ route: 'VIDEO_REQUEST', routeSelectionMethod: 'DETERMINISTIC_RULE', routeFallbackUsed: false });
        currentStage = 'save-chat-entry';
        await trace.span('save-chat-entry', async () => {
          await saveChatEntry({ studentId, lectureId, question, answer, sourceChunkIds: [], sessionId, traceId: trace.traceId });
          await touchSession(studentId, sessionId, question);
        }, () => ({ sourceChunkCount: 0 }));
        finishTrace('SUCCESS', {
          responseStatus: recommendation.status === 'OK' ? 'VIDEO_LINKS_RETURNED' : 'VIDEO_LINKS_UNAVAILABLE',
          videoSearchStatus: recommendation.status,
          videoCount: recommendation.videoCount,
          memoryResult: 'NOT_ATTEMPTED',
          ...(isContentCaptureEnabled() ? { [ATTR.OUTPUT_VALUE]: truncateContent(answer, 2000).value } : {}),
        });
        return { answer, sources: [] };
      }
    }

    // 3. Lazy imports — skipped for any dependency the caller already
    // injected (tests only; production always falls through to these).
    currentStage = 'resolve-dataset-version';
    const generateEmbedding     = deps.generateEmbedding     ?? (await import('../retrieval/embedding.service')).generateEmbedding;
    // All evidence and cached answers use the dataset pinned at the start of the turn.
    const pinnedVersionId = deps.datasetVersionId !== undefined
      ? deps.datasetVersionId
      : await (await import('../retrieval/rag-answer-memory.service')).getActiveDatasetVersionId(lectureId);
    const searchChunksBase      = deps.searchChunks          ?? (await import('../retrieval/vector-search.service')).searchChunks;
    // Search the chunks.
    const searchChunks          = (embedding: number[], lecId: number, limit: number) =>
      searchChunksBase(embedding, lecId, limit, pinnedVersionId ?? undefined);
    // Hybrid (vector + full-text, fused) is only wired in for the real
    // implementation — never when a test has injected its own
    // deps.searchChunks mock, so existing retrieval tests keep seeing exactly
    // the candidates their mock returns. Used only by the single-query path
    // below; decomposed/adaptive retrieval still go through vector-only
    // searchChunks for now (see rag-test-lectures-1-3-results doc).
    const searchChunksHybridBase = deps.searchChunks
      ? undefined
      : (await import('../retrieval/vector-search.service')).searchChunksHybrid;
    const rerankChunksFn        = deps.rerankChunks          ?? (await import('../retrieval/rerank.service')).rerankChunks;
    const dedupeAndSelect       = deps.dedupeAndSelect       ?? (await import('../retrieval/rerank.service')).dedupeAndSelect;
    const reorderForContext     = deps.reorderForContext     ?? (await import('../retrieval/rerank.service')).reorderForContext;
    const generateAnswer        = deps.generateAnswer        ?? (await import('./answer-generation.service')).generateAnswer;
    const resolveRetrievalQuery = deps.resolveRetrievalQuery ?? (await import('../retrieval/query-rewriter.service')).resolveRetrievalQuery;
    const classifyRoute         = deps.classifyRoute         ?? (await import('./query-router.service')).classifyRoute;
    const generateGreeting      = deps.generateGreeting      ?? (await import('./greeting-response.service')).generateGreetingResponse;

    // 4. Load current session's history for follow-up context
    currentStage = 'load-session-history';
    const recentHistory = await trace.span('load-session-history', () =>
      getRecentSessionHistoryForPrompt(studentId, sessionId, env.CHAT.HISTORY_TURNS));
    const historyTurns  = selectHistoryTurns(recentHistory, env.CHAT.HISTORY_TURNS);

    if (historyTurns.length > 0) {
      logger.info(`[CHAT] 📚 Passing ${historyTurns.length} prior turn(s) as context`);
    }

    // Resolve application requests before the normal router picks a path.
    currentStage = 'plan-concept-application';
    const standaloneApplication = standaloneExampleApplication(question);
    const playback = params.playback;
    const playbackTopic = !standaloneApplication && playback?.videoId === lecture.youtube_video_id &&
      playback && isPlaybackExampleRequest(question)
      ? await trace.span('resolve-playback-topic', async () => {
        try {
          return await (deps.getPlaybackTopicContext ?? getPlaybackTopicContext)(lectureId, playback);
        } catch {
          logger.warn(`[CHAT] Could not locate the paused transcript passage for lecture #${lectureId}`);
          return null;
        }
      }, context => ({ playbackTopicFound: Boolean(context) }))
      : null;
    const applicationPlan = standaloneApplication
      ? { kind: 'APPLICATION' as const, application: standaloneApplication }
      : isConceptApplicationCandidate(question, historyTurns.at(-1)?.answer)
        ? await trace.span('plan-concept-application',
          () => (deps.planConceptApplication ?? planConceptApplication)(question, buildHistoryBlock(historyTurns), playbackTopic ?? undefined),
          plan => ({ kind: plan.kind }))
        : { kind: 'DIRECT' as const };
    if (applicationPlan.kind === 'CLARIFY') {
      const answer = CONCEPT_APPLICATION_CLARIFICATION;
      trace.setAttributes({ route: 'CONCEPT_APPLICATION', routeSelectionMethod: 'LLM_CLASSIFIER', routeFallbackUsed: false });
      currentStage = 'save-chat-entry';
      await trace.span('save-chat-entry', async () => {
        await saveChatEntry({ studentId, lectureId, question, answer, sourceChunkIds: [], sessionId, traceId: trace.traceId });
        await touchSession(studentId, sessionId, question);
      }, () => ({ sourceChunkCount: 0 }));
      finishTrace('SUCCESS', {
        responseStatus: 'CLARIFICATION',
        memoryResult: 'NOT_ATTEMPTED',
        ...(isContentCaptureEnabled() ? { [ATTR.OUTPUT_VALUE]: truncateContent(answer, 2000).value } : {}),
      });
      return { answer, sources: [] };
    }

    const application = applicationPlan.kind === 'APPLICATION' ? applicationPlan.application : undefined;
    const socraticTurn = tutoringMode === 'SOCRATIC' && !application
      ? { stage: (socraticState?.stage ?? 0) as SocraticStage, anchorQuestion: socraticState?.anchorQuestion ?? question }
      : undefined;

    // ── Agentic RAG graph (experimental, flag-gated) ──────────────────────
    // When AGENTIC_GRAPH_ENABLED, the LangGraph orchestrator (rag/agentic-
    // graph) owns routing AND the retrieve→grade→generate→verify reasoning
    // loop, including its own groundedness + usefulness verification. The
    // legacy straight-line path below runs unchanged when the flag is off.
    //
    // This branch keeps the cross-cutting concerns the orchestrator owns that
    // the graph does not: it persists via saveChatEntry + touchSession and
    // closes the trace exactly like every other terminal branch. KNOWN gaps
    // vs the legacy path (tracked for follow-up, see agentic-graph/README):
    //   - the legacy output-guardrail is NOT re-run (the graph self-verifies);
    //   - answer-memory is NOT written (the graph does not surface the
    //     retrievalQuery/questionEmbedding the memory writer needs);
    //   - output PII guard and token streaming are not applied in graph mode.
    // Applications use the output guardrail that checks the framework mapping.
    // Socratic turns use the path that records their guided stage with the answer.
    if (env.AGENTIC_GRAPH_ENABLED && tutoringMode !== 'SOCRATIC' && !application) {
      currentStage = 'agentic-graph';
      const { askLectureAgentViaGraph } = await import('../../rag/agentic-graph/entry');
      const graphResult = await trace.span(
        'agentic-graph',
        () => askLectureAgentViaGraph({
          question,
          lectureId,
          lectureTitle: lecture.title,
          history: historyTurns,
          context: { agentProfile, datasetVersionId: pinnedVersionId ?? undefined, tutoringMode },
        }),
        r => ({
          answerLength: r.answer.length,
          agenticGraphTrace: r.trace.join(' | '),
          ...(isContentCaptureEnabled() ? { [ATTR.OUTPUT_VALUE]: truncateContent(r.answer, 2000).value } : {}),
        })
      );
      const answer = graphResult.answer;
      const sources = graphResult.state.documents ?? [];
      currentStage = 'save-chat-entry';
      await trace.span('save-chat-entry', async () => {
        await saveChatEntry({ studentId, lectureId, question, answer, sourceChunkIds: sources.map(c => c.id), sessionId, traceId: trace.traceId });
        await touchSession(studentId, sessionId, question);
      }, () => ({ sourceChunkCount: sources.length }));
      logger.info(`[CHAT] ✅ Agentic-graph answer saved for session #${sessionId} (status=${graphResult.responseStatus})`);
      finishTrace('SUCCESS', {
        // The graph reports its own terminal status, so a refusal/clarification
        // is never recorded as ANSWERED.
        responseStatus: graphResult.responseStatus,
        memoryResult: 'NOT_ATTEMPTED',
        ...(isContentCaptureEnabled() ? { [ATTR.OUTPUT_VALUE]: truncateContent(answer, 2000).value } : {}),
      });
      return { answer, sources };
    }

    // 4b. Route the message before doing any retrieval work — different
    // request shapes use different processing paths instead of every
    // message going through the same vector-search pipeline.
    currentStage = 'classify-query-route';
    const { route, source: routeSource } = application
      ? { route: 'CONCEPT_APPLICATION' as const, source: standaloneApplication ? 'rule' as const : 'llm' as const }
      : socraticTurn
        ? { route: 'FACT_QUESTION' as const, source: 'rule' as const }
        : await trace.span(
          'classify-query-route',
          () => classifyRoute(question),
          r => ({ route: r.route, routingMethod: mapRoutingMethod(r.source), routeFallbackUsed: r.source === 'llm-fallback' })
        );
    logger.info(`[CHAT] 🧭 Route=${route} (source=${routeSource})`);
    trace.setAttributes({ route, routeSelectionMethod: mapRoutingMethod(routeSource), routeFallbackUsed: routeSource === 'llm-fallback' });

    // ── GREETING — no embedding, vector search, reranking, or lecture load.
    if (route === 'GREETING') {
      currentStage = 'generate-greeting-response';
      const answer = await trace.span(
        'generate-greeting-response',
        () => generateGreeting(question, lecture.title, historyTurns),
        a => ({ answerLength: a.length })
      );
      currentStage = 'save-chat-entry';
      await trace.span('save-chat-entry', async () => {
        await saveChatEntry({ studentId, lectureId, question, answer, sourceChunkIds: [], sessionId, traceId: trace.traceId });
        await touchSession(studentId, sessionId, question);
      }, () => ({ sourceChunkCount: 0 }));
      logger.info(`[CHAT] ✅ Greeting answered for session #${sessionId}`);
      // OUTPUT_VALUE was set only on the ANSWERED path, so every other route
      // that produced real text recorded the question and not the reply, and
      // the admin "Input and output" tab showed half a conversation.
      finishTrace('SUCCESS', {
        responseStatus: 'GREETING_ANSWERED',
        memoryResult: 'NOT_ATTEMPTED',
        ...(isContentCaptureEnabled() ? { [ATTR.OUTPUT_VALUE]: truncateContent(answer, 2000).value } : {}),
      });
      return { answer, sources: [] };
    }

    // ── LECTURE_SUMMARY — whole-lecture / hierarchical summarization. Bypasses
    // top-k vector search entirely: a summary must represent the whole
    // lecture, not just the chunks most similar to the word "summary".
    if (route === 'LECTURE_SUMMARY') {
      const summaryModule = await import('../courses/lecture-summary.service');
      const getAllLectureChunksBase  = deps.getAllLectureChunks    ?? summaryModule.getAllLectureChunks;
      // Read the all lecture chunks fn.
      const getAllLectureChunksFn    = (lecId: number) => getAllLectureChunksBase(lecId, pinnedVersionId ?? undefined);
      const generateLectureSummaryFn = deps.generateLectureSummary ?? summaryModule.generateLectureSummary;
      const summaryUnavailable       = summaryModule.LECTURE_SUMMARY_UNAVAILABLE_MESSAGE;

      currentStage = 'fetch-all-lecture-chunks';
      const allChunks = await trace.span(
        'fetch-all-lecture-chunks',
        () => getAllLectureChunksFn(lectureId),
        c => ({ chunkCount: c.length })
      );

      // No content at all: a real "nothing to summarise" answer.
      if (allChunks.length === 0) {
        logger.warn(`[CHAT] ⚠️  No summary available for lecture #${lectureId} (0 chunks found)`);
        currentStage = 'save-chat-entry';
        await trace.span('save-chat-entry', async () => {
          await saveChatEntry({ studentId, lectureId, question, answer: summaryUnavailable, sourceChunkIds: [], sessionId, traceId: trace.traceId });
          await touchSession(studentId, sessionId, question);
        }, () => ({ sourceChunkCount: 0 }));
        finishTrace('SUCCESS', { responseStatus: 'NOT_FOUND', notFoundReason: 'EMPTY_LECTURE', memoryResult: 'NOT_ATTEMPTED' });
        return { answer: summaryUnavailable, sources: [] };
      }

      // Cache the summary for the selected dataset version.
      currentStage = 'summarize-lecture-content';
      const stored = await trace.span(
        'read-stored-summary',
        () => summaryModule.getStoredLectureSummary(lectureId, pinnedVersionId ?? undefined),
        v => ({ storedSummaryHit: !!v })
      );

      const prepared = stored
        ? { result: { summary: stored, batchesAttempted: 0, batchesSucceeded: 0 }, stored: true }
        : await trace.span(
            'summarize-lecture-content', // covers batching + per-batch summarize + combine as one stage
            () => summaryModule.prepareLectureSummary(
              lectureId, pinnedVersionId, lecture.title, allChunks, generateLectureSummaryFn
            ),
            p => ({ summaryProduced: !!p.result.summary, summaryBatchesAttempted: p.result.batchesAttempted, summaryBatchesSucceeded: p.result.batchesSucceeded }),
            p => (!p.result.summary ? 'ERROR' : p.result.batchesSucceeded < p.result.batchesAttempted ? 'FALLBACK' : 'SUCCESS')
          );
      const result = prepared.result;
      trace.setAttributes({ summaryBatchesAttempted: result.batchesAttempted, summaryBatchesSucceeded: result.batchesSucceeded });

      // Content exists but nothing could be summarised — an LLM outage, not
      // an empty lecture. Not saved to chat history, so the failure text is
      // never replayed as context on later turns.
      if (!result.summary) {
        logger.error(`[CHAT] ❌ Summary failed for lecture #${lectureId}: ${result.batchesSucceeded}/${result.batchesAttempted} batch(es) succeeded — returning 503, nothing saved`);
        finishTrace('ERROR', {
          responseStatus: 'ERROR',
          failedStage: 'summarize-lecture-content',
          memoryResult: 'NOT_ATTEMPTED',
          summaryBatchesAttempted: result.batchesAttempted,
          summaryBatchesSucceeded: result.batchesSucceeded,
        });
        throw new AppError(summaryModule.LECTURE_SUMMARY_FAILED_MESSAGE, 503);
      }

      // Some batches failed: say so, so a partial summary is never presented
      // as the whole lecture. (Summaries are never written to answer memory.)
      const partial = result.batchesSucceeded < result.batchesAttempted;
      const summary = partial ? `${result.summary}${summaryModule.PARTIAL_SUMMARY_NOTE}` : result.summary;

      // Kept only when it is whole and freshly generated. A partial summary
      // carries a note saying part of the lecture is missing, and storing that
      // would make one outage permanent.
      const chunkIds = allChunks.map(c => c.id);
      currentStage = 'save-chat-entry';
      await trace.span('save-chat-entry', async () => {
        await saveChatEntry({ studentId, lectureId, question, answer: summary, sourceChunkIds: chunkIds, sessionId, traceId: trace.traceId });
        await touchSession(studentId, sessionId, question);
      }, () => ({ sourceChunkCount: chunkIds.length }));
      logger.info(`[CHAT] ✅ Summary answered for session #${sessionId} (${allChunks.length} chunk(s)${partial ? `, partial ${result.batchesSucceeded}/${result.batchesAttempted}` : ''})`);
      finishTrace('SUCCESS', {
        responseStatus: 'SUMMARY_ANSWERED',
        selectedChunkCount: chunkIds.length,
        memoryResult: 'NOT_ATTEMPTED',
        ...(isContentCaptureEnabled() ? { [ATTR.OUTPUT_VALUE]: truncateContent(summary, 2000).value } : {}),
      });
      return { answer: summary, sources: allChunks };
    }

    // Search for the framework in the lecture before adapting it to the new situation.
    let retrievalQuery = application?.retrievalQuery ?? socraticState?.anchorQuestion ?? question;
    if (route === 'CONTEXTUAL_FOLLOW_UP') {
      currentStage = 'rewrite-contextual-query';
      const rewritten = await trace.span(
        'rewrite-contextual-query',
        () => resolveRetrievalQuery(question, historyTurns),
        r => ({
          rewriteAttempted: r.attempted,
          rewriteSucceeded: r.wasRewritten,
          rewriteFallbackUsed: r.attempted && !r.wasRewritten,
          historyTurnsProvided: historyTurns.length,
          ...(env.OBSERVABILITY.CAPTURE_CONTENT && env.NODE_ENV !== 'production'
            ? { rewrittenQueryPreview: r.query.slice(0, 40) }
            : {}),
        }),
        r => (r.attempted && !r.wasRewritten ? 'FALLBACK' : 'SUCCESS')
      );
      retrievalQuery = rewritten.query;
      if (rewritten.wasRewritten) {
        logger.info(`[CHAT] ✏️  Using rewritten retrieval query: "${logSafeText(retrievalQuery, 80)}"`);
      }
      trace.setAttributes({ rewriteAttempted: rewritten.attempted, rewriteSucceeded: rewritten.wasRewritten, rewriteFallbackUsed: rewritten.attempted && !rewritten.wasRewritten });
    }

    // 4c. Answer-memory lookup — FACT_QUESTION only (a contextual follow-up
    // can still depend on wording only present in the current conversation,
    // even after rewriting, so it's excluded from reuse in this phase). A
    // hit skips embedding/search/rerank/generation entirely; a miss still
    // reuses the embedding this generates below, so retrieval never embeds
    // the same text twice.
    let precomputedEmbedding: number[] | null = null;
    let memoryDatasetVersionId: number | null = null;
    let memoryResultAttr = 'NOT_ATTEMPTED';

    if (route === 'FACT_QUESTION' && piiMasked && tutoringMode !== 'SOCRATIC') {
      logger.info('[CHAT] 🛡️  Answer memory skipped: the question had PII masked');
      // memoryResult stays NOT_ATTEMPTED, as for routes that never use memory;
      // this says why, so the skip rate is measurable (rag_request_log, monitor).
      trace.setAttributes({ memorySkipReason: 'PII_MASKED' });
    }
    if (route === 'FACT_QUESTION' && !piiMasked && tutoringMode !== 'SOCRATIC') {
      currentStage = 'exact-memory-lookup';
      const lookupAnswerMemory = deps.lookupAnswerMemory ?? (await import('../retrieval/rag-answer-memory.service')).lookupAnswerMemory;
      const memoryResult = await trace.span(
        'exact-memory-lookup', // also covers the optional semantic sub-lookup when enabled
        () => lookupAnswerMemory({
          studentId, lectureId, question, generateEmbedding, answerPromptVersion,
          datasetVersionId: pinnedVersionId,
        }),
        r => ({
          memoryResult: r.lookupFailed ? 'LOOKUP_FAILED' : r.hit ? (r.hit.matchType === 'EXACT' ? 'EXACT_HIT' : 'SEMANTIC_HIT') : 'MISS',
          semanticAttempted: env.RAG_MEMORY.SEMANTIC_ENABLED,
          matchType: r.hit?.matchType ?? null,
          matchedMemoryId: r.hit?.memoryId ?? null,
          similarity: r.hit?.similarity ?? null,
        })
      );
      memoryDatasetVersionId = memoryResult.datasetVersionId;
      memoryResultAttr = memoryResult.lookupFailed ? 'LOOKUP_FAILED' : memoryResult.hit ? (memoryResult.hit.matchType === 'EXACT' ? 'EXACT_HIT' : 'SEMANTIC_HIT') : 'MISS';

      if (memoryResult.hit) {
        currentStage = 'record-memory-hit';
        const recordMemoryHit = deps.recordMemoryHit ?? (await import('../retrieval/rag-answer-memory.service')).recordMemoryHit;
        await trace.span(
          'record-memory-hit',
          () => recordMemoryHit(memoryResult.hit!.memoryId),
          () => ({ memoryId: memoryResult.hit!.memoryId })
        );
        currentStage = 'save-chat-entry';
        await trace.span('save-chat-entry', async () => {
          await saveChatEntry({
            studentId, lectureId, question,
            answer: memoryResult.hit!.answer,
            sourceChunkIds: memoryResult.hit!.sourceChunkIds,
            sessionId,
            traceId: trace.traceId,
          });
          await touchSession(studentId, sessionId, question);
        }, () => ({ sourceChunkCount: memoryResult.hit!.sourceChunkIds.length }));
        logger.info(`[CHAT] ✅ Answer-memory ${memoryResult.hit.matchType} hit served for session #${sessionId}`);
        finishTrace('SUCCESS', {
          responseStatus: 'MEMORY_HIT_ANSWERED',
          memoryResult: memoryResultAttr,
          selectedChunkCount: memoryResult.hit.sourceChunkIds.length,
          ...(isContentCaptureEnabled() ? { [ATTR.OUTPUT_VALUE]: truncateContent(memoryResult.hit.answer, 2000).value } : {}),
        });
        return { answer: memoryResult.hit.answer, sources: memoryResult.hit.chunks };
      }

      precomputedEmbedding = memoryResult.embedding;
    }

    // 4d. Selective Subquery Decomposition — operates on the effective
    // self-contained query (retrievalQuery: the rewritten query for
    // CONTEXTUAL_FOLLOW_UP, or the original question for FACT_QUESTION).
    // A cheap deterministic gate decides whether this is even a candidate
    // before any LLM call happens — see rag/query-processing/decomposition/
    // compound-query.detector.ts — so an ordinary question pays zero extra
    // latency. Distinct from and runs after the history rewriter above;
    // never merged into it.
    currentStage = 'decompose-query';
    const decomposeQueryFn = deps.decomposeQuery ?? decomposeQuery;
    const decomposition = await trace.span(
      'decompose-query',
      () => decomposeQueryFn(retrievalQuery),
      (d: SubqueryDecompositionResult) => ({
        'query.decomposition.enabled': env.QUERY_DECOMPOSITION.ENABLED,
        'query.decomposition.mode': d.mode,
        'query.decomposition.reason': d.reason,
        'query.decomposition.llm_used': d.llmUsed,
        'query.decomposition.subquery_count': d.subqueries.length,
      }),
      (d: SubqueryDecompositionResult) =>
        (['CLASSIFIER_TIMEOUT', 'CLASSIFIER_ERROR', 'INVALID_SUBQUERY_LIST'].includes(d.reason) ? 'FALLBACK' : 'SUCCESS')
    );
    trace.setAttributes({ decompositionMode: decomposition.mode, decompositionReason: decomposition.reason });
    if (decomposition.mode === 'DECOMPOSED') {
      logger.info(`[CHAT] 🔀 Decomposed into ${decomposition.subqueries.length} subquery(ies): ${decomposition.subqueries.map(s => `"${logSafeText(s, 50)}"`).join(', ')}`);
    }

    // 5/6. Retrieval — DIRECT reuses the existing single-query embed ->
    // vector-search -> rerank -> dedupe pipeline completely unchanged.
    // DECOMPOSED fans the same building blocks out across every subquery
    // concurrently and merges with coverage-aware selection — see rag/
    // query-processing/retrieval/decomposed-retrieval.service.ts. Both
    // converge on `chunks` (rerank/citation order) before generation.
    let chunks: QnaChunk[];
    let finalCandidateCount: number;
    let uncoveredAspects: string[] = [];
    // Decomposed parts whose lookup failed (outage) — kept out of
    // uncoveredAspects so they are never called "not in this lecture".
    let unavailableAspects: string[] = [];
    // Only ever populated by the DIRECT branch below — a decomposed query
    // has no single embedding representing the parent query (each subquery
    // gets its own, see decomposed-retrieval.service.ts). Answer-memory
    // still needs one for the parent/effective question; it's computed
    // on-demand at the write-memory step below when this stays null.
    let questionEmbedding: number[] | null = null;

    if (decomposition.mode === 'DECOMPOSED') {
      currentStage = 'decomposed-retrieval';
      // A compound question gets a wider context budget than a single one,
      // scaled by its subquery count — see decomposedContextBudget.
      const contextBudget = decomposedContextBudget(decomposition.subqueries.length);
      trace.setAttributes({ 'query.decomposition.context_budget': contextBudget });
      const decomposedResult = await retrieveForDecomposedQuery(
        { lectureId, subqueries: decomposition.subqueries, desiredCount: contextBudget },
        { generateEmbedding, searchChunks, rerankChunks: rerankChunksFn }
      );
      finalCandidateCount = decomposedResult.totalCandidateCount;
      ({ notFound: uncoveredAspects, unavailable: unavailableAspects } =
        splitUncoveredAspects(decomposition.subqueries, decomposedResult.uncoveredSubqueryIndexes, decomposedResult.perSubquery));
      trace.setAttributes({
        'query.decomposition.covered_subqueries': decomposedResult.coveredSubqueryIndexes.join(','),
        'query.decomposition.uncovered_subqueries': decomposedResult.uncoveredSubqueryIndexes.join(','),
        'query.decomposition.unavailable_subqueries': decomposedResult.perSubquery.filter(r => r.failureReason === 'RETRIEVAL_ERROR').map(r => r.index).join(','),
      });

      // Only a complete absence of evidence across every subquery is a real
      // "not found" — partial coverage continues to generation below, which
      // is told (via uncoveredAspects) which part(s) it must not guess at.
      // Zero chunks because a lookup failed (embed/search/rerank outage) is
      // an error, exactly as on the DIRECT path — never "not in this lecture".
      if (decomposedResult.selectedChunks.length === 0) {
        const empty = classifyEmptyDecomposedResult(decomposedResult.perSubquery);
        if (empty.outcome === 'ERROR') {
          retrievalFailureReason = empty.reason;
          throw new Error(`Decomposed retrieval failed (${empty.reason}); no subquery produced evidence`);
        }
        logger.warn(`[CHAT] ⚠️  No subquery produced qualifying evidence — returning not-found message`);
        currentStage = 'save-chat-entry';
        await trace.span('save-chat-entry', async () => {
          await saveChatEntry({ studentId, lectureId, question, answer: LECTURE_NOT_FOUND_MESSAGE, sourceChunkIds: [], sessionId, traceId: trace.traceId });
          await touchSession(studentId, sessionId, question);
        }, () => ({ sourceChunkCount: 0 }));
        finishTrace('SUCCESS', {
          responseStatus: 'NOT_FOUND',
          notFoundReason: empty.reason,
          memoryResult: memoryResultAttr,
          candidateCount: finalCandidateCount,
          selectedChunkCount: 0,
        });
        return { answer: LECTURE_NOT_FOUND_MESSAGE, sources: [] };
      }

      chunks = decomposedResult.selectedChunks;
      logger.info(`[CHAT] ✅ Decomposed retrieval: ${decomposedResult.coveredSubqueryIndexes.length}/${decomposition.subqueries.length} subquery(ies) covered → ${chunks.length} chunks for generation`);

      // 6c. Iterative Adaptive Retrieval — only runs when decomposition's
      // own deterministic coverage signal already found a real gap (never
      // for a fully-covered decomposed query, never for a DIRECT query).
      // Makes at most ADAPTIVE_RETRIEVAL_MAX_ITERATIONS bounded, targeted
      // retrieval attempts for the specific uncovered aspect(s) — see
      // rag/query-processing/adaptive-retrieval/adaptive-retrieval.
      // service.ts for the full stop-condition list. Never re-runs
      // decomposition itself and never broadens beyond what it already
      // identified as missing.
      if (decomposedResult.uncoveredSubqueryIndexes.length > 0) {
        currentStage = 'adaptive-retrieval';
        const runAdaptive = deps.runAdaptiveRetrieval ?? runAdaptiveRetrieval;
        const adaptiveResult = await runAdaptive(
          {
            effectiveQuery: retrievalQuery,
            lectureId,
            subqueries: decomposition.subqueries,
            perSubquery: decomposedResult.perSubquery,
            coveredSubqueryIndexes: decomposedResult.coveredSubqueryIndexes,
            uncoveredSubqueryIndexes: decomposedResult.uncoveredSubqueryIndexes,
            desiredCount: contextBudget,
          },
          { generateEmbedding, searchChunks, rerankChunks: rerankChunksFn }
        );
        trace.setAttributes({
          adaptiveRetrievalTriggered: adaptiveResult.triggered,
          adaptiveRetrievalStopReason: adaptiveResult.stopReason,
        });
        if (adaptiveResult.triggered) {
          chunks = adaptiveResult.selectedChunks;
          // A part adaptive retrieval recovered becomes covered; one that
          // is still uncovered keeps the reason its first lookup had.
          ({ notFound: uncoveredAspects, unavailable: unavailableAspects } =
            splitUncoveredAspects(decomposition.subqueries, adaptiveResult.uncoveredSubqueryIndexes, decomposedResult.perSubquery));
          finalCandidateCount += adaptiveResult.iterations.reduce((sum, it) => sum + it.newChunkCount, 0);
          if (adaptiveResult.coveredSubqueryIndexes.length > decomposedResult.coveredSubqueryIndexes.length) {
            logger.info(`[CHAT] 🔁 Adaptive retrieval recovered evidence for ${adaptiveResult.coveredSubqueryIndexes.length - decomposedResult.coveredSubqueryIndexes.length} subquery(ies) (${adaptiveResult.iterations.length} iteration(s), stopReason=${adaptiveResult.stopReason})`);
          } else {
            logger.info(`[CHAT] 🔁 Adaptive retrieval made no further progress (stopReason=${adaptiveResult.stopReason})`);
          }
        }
      }
    } else {
      // 5. Embed the retrieval query (reuse the embedding computed during
      // answer-memory lookup, if any, instead of generating it twice)
      if (precomputedEmbedding) {
        questionEmbedding = precomputedEmbedding;
      } else {
        logger.info(`[CHAT] 🔍 Embedding: "${logSafeText(retrievalQuery, 60)}"`);
        currentStage = 'generate-query-embedding';
        questionEmbedding = await trace.span(
          'generate-query-embedding',
          () => generateEmbedding(retrievalQuery, true),
          vec => ({ embeddingModelVersion: EMBEDDING_MODEL_VERSION, inputCharLength: retrievalQuery.length, vectorDimension: vec.length, retryCount: 0 })
        );
      }

      // 6. Vector search — lecture-scoped, wider candidate pool for reranking
      currentStage = 'vector-search';
      const CANDIDATE_LIMIT = 15;
      // Just assigned above in both branches — a non-null local so the
      // closure below (which TS can't narrow a captured outer `let`
      // through) has a definitely-number[] value to call searchChunks with.
      const embeddingForSearch: number[] = questionEmbedding!;
      const candidates = await trace.span(
        'vector-search',
        () => searchChunksHybridBase
          ? searchChunksHybridBase(embeddingForSearch, retrievalQuery, lectureId, CANDIDATE_LIMIT, pinnedVersionId ?? undefined)
          : searchChunks(embeddingForSearch, lectureId, CANDIDATE_LIMIT),
        c => ({
          [ATTR.RETRIEVAL_DOCUMENTS]: JSON.stringify(c.map((chunk, i) => ({ id: chunk.id, score: chunk.similarity ?? null, rank: i }))),
          lectureId,
          candidateLimit: CANDIDATE_LIMIT,
          candidateCount: c.length,
          similarityThreshold: SIMILARITY_THRESHOLD,
          topCosineSimilarity: c[0]?.similarity ?? null,
          lowestReturnedSimilarity: c[c.length - 1]?.similarity ?? null,
          zeroCandidateResult: c.length === 0,
          candidateIds: c.map(chunk => chunk.id).join(','),
        })
      );
      finalCandidateCount = candidates.length;
      if (candidates.length === 0) {
        logger.warn(`[CHAT] ⚠️  No relevant chunks found — returning not-found message`);
        currentStage = 'save-chat-entry';
        await trace.span('save-chat-entry', async () => {
          await saveChatEntry({ studentId, lectureId, question, answer: LECTURE_NOT_FOUND_MESSAGE, sourceChunkIds: [], sessionId, traceId: trace.traceId });
          await touchSession(studentId, sessionId, question);
        }, () => ({ sourceChunkCount: 0 }));
        finishTrace('SUCCESS', { responseStatus: 'NOT_FOUND', notFoundReason: 'NO_VECTOR_CANDIDATES', memoryResult: memoryResultAttr, candidateCount: 0 });
        return { answer: LECTURE_NOT_FOUND_MESSAGE, sources: [] };
      }

      logger.info(`[CHAT] ✅ ${candidates.length} candidates (top similarity=${candidates[0].similarity?.toFixed(3)})`);

      // 6b. Rerank — cross-encoder scores the full candidate pool by precise
      // query-chunk relevance (not just the top 5, so dedup below has real
      // backfill material from what's already been computed). Dedup and
      // relevance-floor exclusion are covered by the same span: both are
      // about how many of the reranked candidates survive to generation.
      currentStage = 'rerank-candidates';
      let dedupedAwayCount = 0;
      let belowFloorCount = 0;
      let beyondBudgetCount = 0;
      let topRerankerScore: number | null = null;
      chunks = await trace.span(
        'rerank-candidates',
        async () => {
          const rankedAll = await rerankChunksFn(retrievalQuery, candidates, candidates.length);
          topRerankerScore = rankedAll[0]?.rerankScore ?? null;
          const { selected, dedupedAway } = dedupeAndSelect(rankedAll, 5);
          dedupedAwayCount = dedupedAway.length;
          // dedupeAndSelect stops at the budget (5) before it ever reaches
          // the floor, so "everything not selected or deduped" is NOT what the
          // floor removed. Count the floor directly; the rest is beyond budget.
          belowFloorCount = rankedAll.filter(c => (c.rerankScore ?? 0) < DEFAULT_MIN_RERANK_SCORE).length;
          beyondBudgetCount = Math.max(0, rankedAll.length - belowFloorCount - selected.length - dedupedAway.length);
          return selected;
        },
        c => ({
          [ATTR.RERANKER_MODEL_NAME]: RERANKER_MODEL_VERSION,
          [ATTR.RERANKER_OUTPUT_DOCUMENTS]: JSON.stringify(c.map((chunk, i) => ({ id: chunk.id, score: chunk.rerankScore ?? null, rank: i }))),
          rerankerModelVersion: RERANKER_MODEL_VERSION,
          rerankerInputCount: candidates.length,
          rerankerOutputCount: c.length,
          minRerankScore: DEFAULT_MIN_RERANK_SCORE,
          rerankProvider: env.RETRIEVAL.RERANK_PROVIDER,
          rerankMinScore: DEFAULT_MIN_RERANK_SCORE,
          topRerankerScore,
          lowestSelectedRerankerScore: c[c.length - 1]?.rerankScore ?? null,
          chunksRemovedByRelevanceFloor: belowFloorCount,
          chunksBeyondContextBudget: beyondBudgetCount,
          chunksRemovedByDedupe: dedupedAwayCount,
          selectedChunkIds: c.map(chunk => chunk.id).join(','),
          ...(isContentCaptureEnabled() ? { [ATTR.RERANKER_QUERY]: truncateContent(retrievalQuery, 300).value } : {}),
        })
      );
      if (dedupedAwayCount > 0) {
        logger.info(`[CHAT] 🧹 Deduped ${dedupedAwayCount} duplicate-answer chunk(s) → ${chunks.length} distinct chunks for generation`);
      } else {
        logger.info(`[CHAT] ✅ ${chunks.length} distinct chunks for generation (no duplicates)`);
      }

      // 6d. Everything survived retrieval but the relevance floor removed every
      // candidate — same not-found outcome as zero candidates, without ever
      // calling the LLM with an empty context.
      if (chunks.length === 0) {
        logger.warn(`[CHAT] ⚠️  All candidates fell below the relevance floor — returning not-found message`);
        currentStage = 'save-chat-entry';
        await trace.span('save-chat-entry', async () => {
          await saveChatEntry({ studentId, lectureId, question, answer: LECTURE_NOT_FOUND_MESSAGE, sourceChunkIds: [], sessionId, traceId: trace.traceId });
          await touchSession(studentId, sessionId, question);
        }, () => ({ sourceChunkCount: 0 }));
        finishTrace('SUCCESS', {
          responseStatus: 'NOT_FOUND',
          notFoundReason: 'ALL_CANDIDATES_BELOW_RERANK_FLOOR',
          memoryResult: memoryResultAttr,
          candidateCount: finalCandidateCount,
          selectedChunkCount: 0,
        });
        return { answer: LECTURE_NOT_FOUND_MESSAGE, sources: [] };
      }
    }

    // 7. Generate answer — reorder for the "lost in the middle" effect: best
    // and 2nd-best chunk at the edges of the prompt, worst chunk buried in
    // the middle. chunkIds/sources below intentionally keep rerank order.
    const contextChunks = reorderForContext(chunks);
    currentStage = 'generate-grounded-answer';
    // The streamed draft is PII-redacted piece by piece before it is sent
    // (text already on screen can't be taken back). Groundedness/format are
    // still settled by the final answer, which replaces the draft.
    const stream = application ? undefined : params.stream;
    const piiSafeStream = stream && env.OUTPUT_PII_GUARD.ENABLED
      ? createPiiSafeStream(stream, contextChunks.map(c => c.chunk_text))
      : undefined;
    const draftStream = piiSafeStream ?? stream;
    const answerMode = application && tutoringMode === 'SOCRATIC' ? null : tutoringMode;
    const draftAnswer = await trace.span(
      'generate-grounded-answer',
      // uncoveredAspects is only ever non-empty for a decomposed query with
      // partial coverage — see generateAnswer's doc comment in
      // answer-generation.service.ts for how it's used (a note, never merged into
      // the grounded context itself).
      async () => {
        const draft = await generateAnswer(question, contextChunks, lecture.title, historyTurns, uncoveredAspects, 1, draftStream, agentProfile, unavailableAspects, answerMode, socraticTurn, application);
        piiSafeStream?.flush();
        return draft;
      },
      a => ({
        answerPromptVersion: ANSWER_PROMPT_VERSION,
        contextChunkCount: contextChunks.length,
        contextChunkIds: contextChunks.map(c => c.id).join(','),
        answerCharLength: a.length,
        uncoveredAspectCount: uncoveredAspects.length,
        unavailableAspectCount: unavailableAspects.length,
        ...(isContentCaptureEnabled() ? { [ATTR.OUTPUT_VALUE]: truncateContent(a, 2000).value } : {}),
      })
    );

    // 7b. Output Guardrail — post-generation groundedness verification (see
    // rag/guardrails/output/output-guardrail.service.ts). Judges the draft
    // against the exact contextChunks actually supplied to the generator,
    // never a fresh retrieval pass — Iterative Adaptive Retrieval already
    // owns pre-generation evidence gaps. Verify -> optional bounded revise
    // -> re-verify -> the result below is what actually gets persisted;
    // an unsupported draft never reaches chat_history/answer memory.
    currentStage = 'output-guardrail';
    const runGuardrail = deps.runOutputGuardrail ?? runOutputGuardrail;
    const guardrailOutcome = await runGuardrail({
      question,
      // Selective Output Format Validation reads its LIST/TABLE signals
      // from the same effective, self-contained query already used for
      // retrieval — see OutputGuardrailParams.effectiveQuery's doc comment.
      effectiveQuery: application ? question : retrievalQuery,
      uncoveredAspects,
      unavailableAspects,
      evidenceTexts: contextChunks.map(c => c.chunk_text),
      draftAnswer,
      notFoundMessage: LECTURE_NOT_FOUND_MESSAGE,
      tutoringMode: tutoringMode === 'SOCRATIC' ? null : tutoringMode,
      application,
      recentApplicationAnswers: application ? historyTurns.map(turn => turn.answer) : undefined,
    });
    trace.setAttributes({
      answerVerificationEnabled: env.ANSWER_VERIFICATION.ENABLED || Boolean(application),
      answerVerificationDecision: guardrailOutcome.decision,
      answerVerificationReason: guardrailOutcome.reason,
      answerVerificationVerified: guardrailOutcome.verified,
      outputFormatExpected: guardrailOutcome.expectedFormat,
      outputFormatValid: guardrailOutcome.formatValid,
      outputFormatRepairAttempted: guardrailOutcome.formatRepairAttempted,
      outputFormatRepairSucceeded: guardrailOutcome.formatRepairSucceeded,
      formatRepairRejected: guardrailOutcome.formatRepairRejected,
      outputPiiDetected: guardrailOutcome.piiDetected,
      outputPiiCategories: guardrailOutcome.piiCategories.join(','),
    });
    if (guardrailOutcome.reason !== 'VERIFIED') {
      logger.info(`[CHAT] 🛡️  Output guardrail: ${guardrailOutcome.reason} (verified=${guardrailOutcome.verified}, revisionAttempted=${guardrailOutcome.revisionAttempted})`);
    }
    // The verifier could not run. Failing closed means the draft is not
    // served, but this is an outage, not "the lecture doesn't cover it": it
    // is traced as an ERROR and nothing is saved to chat history or answer
    // memory, so a transient failure never becomes a permanent turn.
    if (guardrailOutcome.verificationUnavailable) {
      logger.error(`[CHAT] ❌ Answer verification unavailable (${guardrailOutcome.reason}) — returning 503, nothing saved`);
      finishTrace('ERROR', {
        responseStatus: 'ERROR',
        failedStage: 'output-guardrail',
        answerVerificationReason: guardrailOutcome.reason,
        memoryResult: memoryResultAttr,
        candidateCount: finalCandidateCount,
        selectedChunkCount: chunks.length,
      });
      throw new AppError(VERIFICATION_UNAVAILABLE_MESSAGE, 503);
    }
    if (guardrailOutcome.piiDetected) {
      logger.info(`[CHAT] 🛡️  Output guardrail: PII sanitized in final answer (${guardrailOutcome.piiCategories.join(', ')})`);
    }
    const answer = guardrailOutcome.finalAnswer;
    const isNotFoundAnswer = answer.trim() === LECTURE_NOT_FOUND_MESSAGE;
    const applicationUnverified = application && answer === APPLICATION_UNVERIFIED_MESSAGE;
    const sources = application && (isNotFoundAnswer || applicationUnverified) ? [] : chunks;

    // 8. Save and touch session
    const chunkIds = sources.map((c: QnaChunk) => c.id);
    currentStage = 'save-chat-entry';
    const savedEntryId = await trace.span('save-chat-entry', async () => {
      if (socraticTurn && guardrailOutcome.verified && answer.trim() !== LECTURE_NOT_FOUND_MESSAGE) {
        // Verified Socratic turns advance and persist atomically. No partial chat
        // row survives a stale stage or a failed database transaction.
        return saveVerifiedSocraticTurn({studentId,lectureId,sessionId,question,answer,
          sourceChunkIds:chunkIds,traceId:trace.traceId,
          anchorQuestion:socraticTurn.anchorQuestion,stage:socraticTurn.stage});
      }
      const id = await saveChatEntry({ studentId, lectureId, question, answer, sourceChunkIds: chunkIds, sessionId, traceId: trace.traceId });
      await touchSession(studentId, sessionId, question);
      return id;
    }, () => ({ sourceChunkCount: chunkIds.length }));

    // 9. Answer-memory write — FACT_QUESTION only, after a successful,
    // grounded, chunk-backed answer is already saved, AND only once output
    // verification actually passed (guardrailOutcome.verified). A
    // conservative fallback (verification failed/timed out/never got
    // verified) must never be cached as if it were a good answer — for a
    // transient verifier failure in particular, caching that fallback
    // would keep serving "not found" for a question retrieval could
    // actually answer. Best-effort: any failure here must never change the
    // response already returned below. An answer that says a part "couldn't
    // be retrieved right now" is transient by definition, so it is never cached.
    // Nor is the answer to a question that had PII masked (see piiMasked).
    //
    // guardrailOutcome.verified alone is NOT enough: the generator can
    // itself draft the exact LECTURE_NOT_FOUND_MESSAGE (SYSTEM_PROMPT rule 2,
    // when it decides the context doesn't cover the question), and the
    // groundedness verifier correctly marks that VERIFIED — a refusal makes
    // no unsupported claims, so there's nothing to flag. Without this check,
    // that self-reported "not found" gets cached as if it were a real
    // answer, and a later retrieval fix (e.g. hybrid search) that would have
    // found the real answer never gets the chance — the cached refusal keeps
    // being served instead (2026-11-03 RAG test, Finding 2 follow-up).
    if (route === 'FACT_QUESTION' && tutoringMode !== 'SOCRATIC' && !piiMasked && guardrailOutcome.verified && !isNotFoundAnswer && unavailableAspects.length === 0) {
      currentStage = 'write-answer-memory';
      try {
        const memoryService = await import('../retrieval/rag-answer-memory.service');
        const writeAnswerMemory = deps.writeAnswerMemory ?? memoryService.writeAnswerMemory;
        // The version every retrieval in this request used. Re-reading the
        // active version here (after a failed lookup) could file the answer
        // under a dataset published mid-request, which it was not generated
        // from — and unchanged rows keep their chunk ids, so the membership
        // guard would not catch it.
        const datasetVersionId = pinnedVersionId ?? memoryDatasetVersionId;
        if (datasetVersionId === null) throw new Error('lecture has no active dataset version');
        // A decomposed query never computes a single embedding for the
        // parent/effective question (each subquery gets its own — see
        // decomposed-retrieval.service.ts, and the "do not distort the
        // architecture to reuse a parent-query embedding" rule this
        // implements). Answer-memory still needs one to support the
        // optional semantic-similarity lookup, so it's computed here, once,
        // only when actually persisting — never during retrieval itself.
        const memoryEmbedding = questionEmbedding ?? await generateEmbedding(retrievalQuery, true);
        await trace.span(
          'write-answer-memory',
          () => writeAnswerMemory({
            studentId,
            lectureId,
            sourceChatHistoryId: savedEntryId,
            originalQuestion: question,
            retrievalQuery,
            answer,
            sourceChunkIds: chunkIds,
            questionEmbedding: memoryEmbedding,
            datasetVersionId,
            answerPromptVersion,
          }),
          () => ({ writeAttempted: true, sourceChunkCount: chunkIds.length })
        );
        if (memoryResultAttr === 'MISS') memoryResultAttr = 'ENTRY_CREATED';
      } catch (err) {
        logger.warn(`[CHAT] ⚠️  Answer-memory write skipped: ${(err as Error).message}`);
        if (memoryResultAttr === 'MISS') memoryResultAttr = 'WRITE_FAILED';
      }
    }

    logger.info(`[CHAT] ✅ Answer saved for session #${sessionId}`);
    finishTrace('SUCCESS', {
      responseStatus: applicationUnverified ? 'APPLICATION_UNVERIFIED' : application && isNotFoundAnswer ? 'NOT_FOUND' : 'ANSWERED',
      memoryResult: memoryResultAttr,
      candidateCount: finalCandidateCount,
      selectedChunkCount: chunks.length,
      answerCharLength: answer.length,
      ...(isContentCaptureEnabled() ? { [ATTR.OUTPUT_VALUE]: truncateContent(answer, 2000).value } : {}),
    });
    return { answer, sources };
  } catch (err) {
    if (err instanceof AppError) {
      // Most AppErrors are thrown right after their own finishTrace call; the
      // rest (LLM "AI model failed…", missing provider key, unknown provider,
      // lecture 404, …) are recorded here so they still count as errors.
      if (!traceFinished) finishTrace('ERROR', { responseStatus: 'ERROR', failedStage: currentStage });
      throw err;
    }
    const notFoundReason: NotFoundReason | undefined =
      retrievalFailureReason ? retrievalFailureReason
      : currentStage === 'generate-query-embedding' ? 'EMBEDDING_FAILURE'
      : currentStage === 'vector-search' ? 'VECTOR_SEARCH_FAILURE'
      : currentStage === 'rerank-candidates' ? 'RERANKER_FAILURE'
      : undefined;
    finishTrace('ERROR', { responseStatus: 'ERROR', failedStage: currentStage, ...(notFoundReason ? { notFoundReason } : {}) });
    throw err;
  }
  }
};

// Read the chat history.
// ── LEGACY HELPERS (kept for ChatDrawer / admin analytics) ────
export const getChatHistory = async (
  studentId: string,
  lectureId: number
): Promise<ChatHistoryEntry[]> => {
  const { rows } = await query<ChatHistoryEntry>(
    `SELECT ch.*, ${SOURCES_SQL}
     FROM chat_history ch
     WHERE ch.student_id = $1 AND ch.lecture_id = $2 AND ch.cleared_by_student = FALSE
     ORDER BY ch.created_at ASC`,
    [studentId, lectureId]
  );
  return rows;
};

// Clear the chat.
export const clearChat = async (studentId: string, lectureId: number): Promise<void> => {
  // Hide old history and remove the matching Socratic topics as one unit.
  // Student ownership and lecture scope are enforced in BOTH statements.
  const { default: pool } = await import('../../config/database');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE chat_history SET cleared_by_student = TRUE
       WHERE student_id = $1 AND lecture_id = $2 AND cleared_by_student = FALSE`,
      [studentId, lectureId]
    );
    if (process.env.ADAPTIVE_TUTORING_SOCRATIC_ENABLED === 'true') {
      await client.query(
        'DELETE FROM socratic_chat_state WHERE student_id=$1 AND lecture_id=$2',
        [studentId, lectureId]
      );
    }
    await client.query('COMMIT');
  } catch(err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally { client.release(); }
};

// Delete the chat entry.
export const deleteChatEntry = async (studentId: string, entryId: number): Promise<boolean> => {
  const { rowCount } = await query(
    `UPDATE chat_history SET cleared_by_student = TRUE
     WHERE id = $1 AND student_id = $2 AND cleared_by_student = FALSE`,
    [entryId, studentId]
  );
  return (rowCount ?? 0) > 0;
};

// Rename the chat entry.
export const renameChatEntry = async (studentId: string, entryId: number, label: string): Promise<boolean> => {
  const { rowCount } = await query(
    `UPDATE chat_history SET display_label = $3
     WHERE id = $1 AND student_id = $2 AND cleared_by_student = FALSE`,
    [entryId, studentId, label]
  );
  return (rowCount ?? 0) > 0;
};

// Read the paginated chat history.
export const getPaginatedChatHistory = async (
  studentId: string,
  lectureId: number,
  limit: number,
  offset: number
): Promise<{ entries: ChatHistoryEntry[]; total: number }> => {
  const [{ rows }, { rows: countRows }] = await Promise.all([
    query<ChatHistoryEntry>(
      `SELECT ch.*, ${SOURCES_SQL}
       FROM chat_history ch
       WHERE ch.student_id = $1 AND ch.lecture_id = $2 AND ch.cleared_by_student = FALSE
       ORDER BY ch.created_at DESC LIMIT $3 OFFSET $4`,
      [studentId, lectureId, limit, offset]
    ),
    query<{ count: string }>(
      `SELECT COUNT(*) FROM chat_history WHERE student_id = $1 AND lecture_id = $2 AND cleared_by_student = FALSE`,
      [studentId, lectureId]
    ),
  ]);
  return { entries: rows, total: parseInt(countRows[0].count, 10) };
};

// Search the chat history.
export const searchChatHistory = async (
  studentId: string,
  lectureId: number,
  searchQuery: string
): Promise<ChatHistoryEntry[]> => {
  const trimmed = searchQuery.trim();
  if (!trimmed) return [];
  const words  = trimmed.split(/\s+/).filter(Boolean);
  const params: (string | number)[] = [studentId, lectureId];
  const wordClauses = words.map(word => {
    const escaped = word.replace(/[.*+?[\]{}()|^$\\]/g, '\\$&');
    const pattern  = `\\m${escaped}\\M`;
    const idx      = params.length + 1;
    params.push(pattern);
    return `(ch.question ~* $${idx} OR ch.answer ~* $${idx} OR COALESCE(ch.display_label,'') ~* $${idx})`;
  });
  const { rows } = await query<ChatHistoryEntry>(
    `SELECT ch.*, ${SOURCES_SQL}
     FROM chat_history ch
     WHERE ch.student_id = $1 AND ch.lecture_id = $2 AND ch.cleared_by_student = FALSE
       AND (${wordClauses.join(' AND ')})
     ORDER BY ch.created_at DESC LIMIT 50`,
    params
  );
  return rows;
};
