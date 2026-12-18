import { Command, interrupt } from '@langchain/langgraph';
import { query } from '../../config/database';
import { effectiveTutoringMode, modeAwarePromptVersion } from '../../services/tutoring/tutoring-mode.service';
import { env } from '../../config/env';
import { AppError } from '../../middleware/errorHandler';
import { ChatHistoryEntry, QnaChunk, LectureAgentProfile } from '../../types';
import { getLectureById } from '../../services/courses/lecture.service';
import { getLectureReadiness, LectureReadiness } from '../../services/datasets/dataset-version.service';
import { logger } from '../../utils/logger';
import { EMBEDDING_MODEL_VERSION } from '../../services/retrieval/embedding.service';
import { RERANKER_MODEL_VERSION, DEFAULT_MIN_RERANK_SCORE } from '../../services/retrieval/rerank.service';
import { SIMILARITY_THRESHOLD } from '../../services/retrieval/vector-search.service';
import { ANSWER_PROMPT_VERSION, buildHistoryBlock } from '../../services/chat/answer-generation.service';
import {
  CONCEPT_APPLICATION_CLARIFICATION, isConceptApplicationCandidate, planConceptApplication,
  standaloneExampleApplication,
} from '../../services/tutoring/concept-application.service';
import { RequestTrace, recordTrace } from '../../observability/tracer';
import { ATTR } from '../../observability/otel-semconv';
import { isContentCaptureEnabled, truncateContent, logSafeText } from '../../observability/sanitize';
import type { FinishedTrace, NotFoundReason, SafeMetadata } from '../../observability/types';
import { OBSERVABILITY_SCHEMA_VERSION } from '../../observability/types';
import { runInputGuardrails, REJECTION_MESSAGE_BY_REASON } from '../guardrails/input/input-guardrail.service';
import type { InputGuardrailResult } from '../guardrails/input/input-guardrail.service';
import { decomposeQuery } from '../query-processing/decomposition/subquery-decomposition.service';
import type { SubqueryDecompositionResult } from '../query-processing/decomposition/subquery-decomposition.types';
import type { AdaptiveRetrievalParams } from '../query-processing/adaptive-retrieval/adaptive-retrieval.service';
import type { AdaptiveRetrievalResult } from '../query-processing/adaptive-retrieval/adaptive-retrieval.types';
import type { SubqueryRetrievalDeps } from '../query-processing/retrieval/decomposed-retrieval.service';
import {
  APPLICATION_UNVERIFIED_MESSAGE, finalizeFixedReply, runOutputGuardrail, VERIFICATION_UNAVAILABLE_MESSAGE,
} from '../guardrails/output/output-guardrail.service';
import type { OutputGuardrailParams } from '../guardrails/output/output-guardrail.service';
import type { OutputGuardrailResult } from '../guardrails/output/answer-verification.types';
import type { ConversationTurn } from '../../services/chat/answer-generation.service';
import type { DedupeResult } from '../../services/retrieval/rerank.service';
import type { RetrievalQueryResult } from '../../services/retrieval/query-rewriter.service';
import { classifyRoute as classifyLectureQueryRoute, isLectureSummaryRequest, type RouteClassification } from '../../services/chat/query-router.service';
import type { WriteMemoryParams } from '../../services/retrieval/rag-answer-memory.service';
import type { AgentProfileLookup } from '../../services/courses/lecture-agent-profile.service';

import { detectAndSanitizePii } from '../guardrails/input/guards/pii-detection.guard';
import { getSocraticState, saveVerifiedSocraticTurn } from '../../services/tutoring/socratic-state.service';
import {
  getRecentSessionHistoryForPrompt, saveChatEntry, saveRevisedChatEntry, touchSession, validateRevisedTurn,
} from '../../services/chat/chat-turn.service';
import { generateEmbedding as embedQuestion } from '../../services/retrieval/embedding.service';
import { classifyEmptyDecomposedResult, decomposedContextBudget, mergeAndSelectWithCoverage, retrieveForSubquery, SINGLE_QUERY_CONTEXT_CHUNKS, splitUncoveredAspects } from '../query-processing/retrieval/decomposed-retrieval.service';
import { buildRagGraph, type RagNodes } from './graph';
import { analyzeQuery } from './query-analysis';
import { distinctRetryQuery, gradeRetrieval, missedHeading, retrievalQueryKey, retryQuestion, selectGradedEvidence, type EvidenceGrade } from './retrieval-analysis';
import { PostgresCheckpointer } from './postgres-checkpointer';
import { isContextDependent } from '../../services/retrieval/query-rewriter.service';
import { listRequest } from '../query-processing/retrieval/list-query';
import { getPlaybackPassage, referencesPlayback, type PlaybackPosition } from '../../services/transcripts/playback-context.service';
import type { Category, RagStateValue } from './state';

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
  runInputGuardrails?:     (question: string) => Promise<InputGuardrailResult>;
  generateEmbedding?:      (text: string, isQuery?: boolean) => Promise<number[]>;
  searchChunks?:           (embedding: number[], lectureId: number, limit: number, datasetVersionId?: number) => Promise<QnaChunk[]>;
  rerankChunks?:           (question: string, candidates: QnaChunk[], topN?: number) => Promise<QnaChunk[]>;
  dedupeAndSelect?:        (rankedChunks: QnaChunk[], desiredCount?: number, minRerankScore?: number) => DedupeResult;
  reorderForContext?:      (chunks: QnaChunk[]) => QnaChunk[];
  generateAnswer?:         typeof import('../../services/chat/answer-generation.service').generateAnswer;
  // Resolves the lecture's agent profile by lecture_id only (see
  // lecture-agent-profile.service.ts). Defaults to the real service.
  getAgentProfile?:        (lectureId: number) => Promise<AgentProfileLookup>;
  // Dataset readiness (active version fully embedded). Defaults to the real service.
  getLectureReadiness?:    (lectureId: number) => Promise<LectureReadiness>;
  persistentCheckpoints?: boolean;
  gradeRetrieval?: typeof gradeRetrieval;
  retryQuestion?: typeof retryQuestion;
  analyzeQuery?: typeof analyzeQuery;
  resolveRetrievalQuery?:  (question: string, history: ConversationTurn[]) => Promise<RetrievalQueryResult>;
  classifyRoute?:          (question: string) => Promise<RouteClassification>;
  planConceptApplication?: typeof planConceptApplication;
  generateGreeting?:       (message: string, lectureTitle: string, history?: ConversationTurn[]) => Promise<string>;
  decomposeQuery?:         (effectiveQuery: string) => Promise<SubqueryDecompositionResult>;
  runAdaptiveRetrieval?:   (params: AdaptiveRetrievalParams, deps: SubqueryRetrievalDeps) => Promise<AdaptiveRetrievalResult>;
  runOutputGuardrail?:     (params: OutputGuardrailParams) => Promise<OutputGuardrailResult>;
  getAllLectureChunks?:    (lectureId: number, datasetVersionId?: number) => Promise<QnaChunk[]>;
  // Test-only: pin the request to this dataset version instead of resolving the active one.
  datasetVersionId?:       number | null;
  getStoredLectureSummary?: typeof import('../../services/courses/lecture-summary.service').getStoredLectureSummary;
  lookupAnswerMemory?:     typeof import('../../services/retrieval/rag-answer-memory.service').lookupAnswerMemory;
  writeAnswerMemory?:      (params: WriteMemoryParams) => Promise<void | boolean>;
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

export const askLectureAgent = async (
  params: {
    studentId: string;
    lectureId: number;
    question:  string;
    sessionId: number;
    tutoringMode?: unknown;
    playback?: PlaybackPosition;
    replaceFromTurnId?: number;
    onStage?: (stage: 'processing' | 'searching' | 'verifying') => void;
  },
  deps: AskLectureAgentDeps = {}
): Promise<{ answer: string; sources: QnaChunk[]; turnId?: number }> => {
  const { studentId, lectureId, sessionId, replaceFromTurnId, playback } = params;
  const playbackQuestion = referencesPlayback(params.question, !!playback);
  const isRevision = replaceFromTurnId !== undefined;
  let turnId: number | undefined;
  // Only server-approved enum values may affect the teaching prompt.
  let tutoringMode = effectiveTutoringMode(params.tutoringMode);
  const emitted = new Set<string>();
  const progress = (stage: 'processing' | 'searching' | 'verifying') => {
    if (emitted.has(stage)) return;
    emitted.add(stage);
    params.onStage?.(stage);
  };
  const trace = new RequestTrace('ask-lecture-agent');
  const onTraceComplete = deps.onTraceComplete ?? recordTrace;
  trace.setAttributes({
    requestId: trace.traceId,
    lectureId,
    sessionId,
    studentId,
    // Keep receipt of the player's position observable even when the
    // question takes the general lecture route.
    playbackPositionMs: playback?.positionMs ?? null,
    playbackQuestion,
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
  let currentStage = 'preflight';
  let retrievalFailureReason: NotFoundReason | undefined;

  // Wait for the graph node around the terminal decision to close its span.
  let terminalTrace: { status: 'SUCCESS' | 'ERROR'; attributes: SafeMetadata } | undefined;
  const finishTrace = (status: 'SUCCESS' | 'ERROR', attributes: SafeMetadata) => {
    terminalTrace ??= { status, attributes };
  };
  const emitTrace = () => {
    const result = terminalTrace ?? { status: 'ERROR' as const, attributes: { failedStage: currentStage } };
    const finished = trace.end(result.status, result.attributes);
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


  const generateEmbedding = deps.generateEmbedding ?? embedQuestion;
  const { searchChunks, searchChunksHybrid } = await import('../../services/retrieval/vector-search.service');
  const { rerankChunks, dedupeAndSelect: selectChunks, reorderForContext: reorder } = await import('../../services/retrieval/rerank.service');
  const rerankChunksFn = deps.rerankChunks ?? rerankChunks;
  const dedupeAndSelect = deps.dedupeAndSelect ?? selectChunks;
  const reorderForContext = deps.reorderForContext ?? reorder;
  const resolveRetrievalQuery = deps.resolveRetrievalQuery ?? (await import('../../services/retrieval/query-rewriter.service')).resolveRetrievalQuery;
  const classifyRoute = deps.classifyRoute ?? classifyLectureQueryRoute;
  const searchChunksHybridBase = deps.searchChunks ? undefined : searchChunksHybrid;
  const pinnedSearch = (version: number | null) => (embedding: number[], id: number, limit: number, text?: string) =>
    searchChunksHybridBase && text
      ? searchChunksHybridBase(embedding, text, id, limit, version ?? undefined)
      : (deps.searchChunks ?? searchChunks)(embedding, id, limit, version ?? undefined);
  const maxRetrievalAttempts = deps.searchChunks && !deps.retryQuestion && !deps.persistentCheckpoints
    ? 1 : env.RETRIEVAL.MAX_ATTEMPTS;

  const preflight: RagNodes['preflight'] = async () => {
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
    const getAgentProfile = deps.getAgentProfile ?? (await import('../../services/courses/lecture-agent-profile.service')).getAgentProfileByLectureId;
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
    const modeVersion = modeAwarePromptVersion((await import('../../services/retrieval/rag-answer-memory.service')).getEffectiveAnswerPromptVersion(agentProfile), tutoringMode);
    // Isolate old answers generated without the list-specific evidence guidance.
    const answerPromptVersion = listRequest(params.question) ? modeVersion + '+list:1' : modeVersion;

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
    if (isRevision) await validateRevisedTurn(studentId, lectureId, sessionId, replaceFromTurnId);

    const pinnedDatasetVersionId = deps.datasetVersionId !== undefined ? deps.datasetVersionId
      : readiness.datasetVersionId !== undefined ? readiness.datasetVersionId
        : await (await import('../../services/retrieval/rag-answer-memory.service')).getActiveDatasetVersionId(lectureId);
    if (pinnedDatasetVersionId === null && !deps.getLectureReadiness) {
      throw new AppError('AI tutor is not ready for this lecture yet. Please wait for processing.', 400);
    }
    return { lectureTitle: lecture.title, agentProfile, answerPromptVersion, pinnedDatasetVersionId, tutoringMode };
  };

  const inputGuardrail: RagNodes['inputGuardrail'] = async () => {
    const question = params.question;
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

    const maskedQuestion = guardrailResult.action === 'REJECT' ? '' : guardrailResult.sanitizedInput ?? question;
    trace.setAttributes({
      ...(maskedQuestion && isContentCaptureEnabled() ? { [ATTR.INPUT_VALUE]: truncateContent(maskedQuestion, 500).value } : {}),
    });
    return { guardrailResult, maskedQuestion,
      ...(guardrailResult.action === 'REJECT' && guardrailResult.reason !== 'NOT_ENGLISH' ? { category: 'unsafe' as const } : {}) };
  };

  const reject: RagNodes['reject'] = ({ guardrailResult }) => {
      logger.warn(`[CHAT] 🛡️  Input guardrail rejected question (reason=${guardrailResult.reason})`);
      finishTrace('SUCCESS', {
        responseStatus: 'GUARDRAIL_REJECTED',
        memoryResult: 'NOT_ATTEMPTED',
        guardrailReason: guardrailResult.reason,
      });
      const message = (guardrailResult.reason && REJECTION_MESSAGE_BY_REASON[guardrailResult.reason])
        || 'Your message could not be processed. Please rephrase your question.';
      throw new AppError(message, 400);
  };

  const socratic: RagNodes['socratic'] = async ({ maskedQuestion }) => {
    currentStage = 'load-socratic-stage';
    const stored = isRevision ? null : await getSocraticState(studentId, lectureId, sessionId);
    return { socraticTurn: { stage: stored?.stage ?? 0, anchorQuestion: stored?.anchorQuestion ?? maskedQuestion } };
  };

  const queryAnalysis: RagNodes['queryAnalysis'] = async ({
    maskedQuestion: question, agentProfile, lectureTitle, clarificationRound, socraticTurn: preparedSocraticTurn,
    pinnedDatasetVersionId,
  }) => {
    progress('processing');
    // 2. Persist question for admin analytics before AI call
    currentStage = 'record-student-question';
    await query(
      'INSERT INTO student_questions (student_id, lecture_id, question) VALUES ($1, $2, $3)',
      [studentId, lectureId, question]
    );

    // A reference to the player has its own evidence. The same words at
    // another pause must not resolve to a previous answer or shared memory.
    if (playbackQuestion) {
      currentStage = 'load-playback-passage';
      progress('searching');
      const playbackPassage = playback ? await trace.span(currentStage,
        () => getPlaybackPassage(lectureId, playback, pinnedDatasetVersionId),
        passage => ({ positionMs: playback.positionMs, transcriptMatched: Boolean(passage) }),
      ) : null;
      trace.setAttributes({ route: 'CONTEXTUAL_FOLLOW_UP', routeSelectionMethod: 'DETERMINISTIC_RULE' });
      return {
        category: 'playback', playbackPassage, standaloneQuery: question, memoryEligible: false,
        history: [], subQueries: [], documents: [], uncoveredAspects: [], unavailableAspects: [],
        needsClarification: false, socraticTurn: undefined,
      };
    }

    // 4. Load current session's history for follow-up context
    currentStage = 'load-session-history';
    const recentHistory = await trace.span('load-session-history', () =>
      getRecentSessionHistoryForPrompt(studentId, sessionId, env.CHAT.HISTORY_TURNS, replaceFromTurnId));
    const historyTurns = selectHistoryTurns(recentHistory, env.CHAT.HISTORY_TURNS).map(turn => ({
      question: detectAndSanitizePii(turn.question).sanitizedInput ?? turn.question,
      answer: detectAndSanitizePii(turn.answer).sanitizedInput ?? turn.answer,
    }));

    if (historyTurns.length > 0) {
      logger.info(`[CHAT] 📚 Passing ${historyTurns.length} prior turn(s) as context`);
    }

    const hasTestAnalysisOverrides = deps.classifyRoute || deps.resolveRetrievalQuery || deps.decomposeQuery || deps.planConceptApplication;
    if (deps.analyzeQuery || !hasTestAnalysisOverrides) {
      currentStage = 'query-analysis';
      const analysis = await trace.span('query-analysis', () => (deps.analyzeQuery ?? analyzeQuery)({
        question, lectureTitle, lectureScope: agentProfile.instructions, history: historyTurns,
        clarificationAllowed: env.CLARIFICATION_ENABLED && !clarificationRound && !preparedSocraticTurn,
      }), result => ({ category: result.category, subqueryCount: result.subQueries.length, source: result.source }));
      const { application, needsClarification, clarifyingQuestion, subQueries, source } = analysis;
      const category = preparedSocraticTurn?.stage && analysis.category === 'out_of_scope' ? 'followup' : analysis.category;
      const socraticTurn = !application && category !== 'summary' && category !== 'greeting' && category !== 'out_of_scope'
        ? preparedSocraticTurn : undefined;
      const route = application ? 'CONCEPT_APPLICATION' : category === 'summary' ? 'LECTURE_SUMMARY'
        : category === 'greeting' ? 'GREETING' : category === 'followup' ? 'CONTEXTUAL_FOLLOW_UP'
          : category === 'out_of_scope' ? 'OUT_OF_SCOPE' : 'FACT_QUESTION';
      trace.setAttributes({ route, routeSelectionMethod: mapRoutingMethod(source), routeFallbackUsed: source === 'llm-fallback',
        decompositionMode: subQueries.length ? 'DECOMPOSED' : 'DIRECT', 'query.decomposition.parts': subQueries.length });
      return {
        category, application, needsClarification: needsClarification && !clarificationRound, clarifyingQuestion, subQueries, socraticTurn,
        history: historyTurns, standaloneQuery: socraticTurn?.stage ? socraticTurn.anchorQuestion : analysis.standaloneQuery,
        memoryEligible: !clarificationRound && source !== 'llm-fallback' && category === 'fact' && !application && !socraticTurn && !subQueries.length && !isContextDependent(question),
      };
    }

    // Existing injected unit fixtures supply per-stage analysis mocks.
    // Resolve application requests before the normal router picks a path.
    currentStage = 'plan-concept-application';
    const summaryRequested = isLectureSummaryRequest(question);
    const standaloneApplication = standaloneExampleApplication(question);
    const previousTurn = summaryRequested ? undefined : historyTurns.at(-1);
    const exampleRequested = !!standaloneApplication || isConceptApplicationCandidate(question, previousTurn);
    const applicationPlan = standaloneApplication
      ? { kind: 'APPLICATION' as const, application: standaloneApplication }
      : exampleRequested
        ? await trace.span('plan-concept-application',
          () => (deps.planConceptApplication ?? planConceptApplication)(question, buildHistoryBlock(historyTurns)),
          plan => ({ kind: plan.kind }))
        : { kind: 'DIRECT' as const };
    const application = applicationPlan.kind === 'APPLICATION' ? applicationPlan.application : undefined;
    const socraticTurn = !application && !summaryRequested ? preparedSocraticTurn : undefined;
    if (applicationPlan.kind === 'CLARIFY') {
      trace.setAttributes({ route: 'CONCEPT_APPLICATION' });
      return { needsClarification: true, clarifyingQuestion: CONCEPT_APPLICATION_CLARIFICATION };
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
    trace.setAttributes({ route, ...(routeSource ? {
      routeSelectionMethod: mapRoutingMethod(routeSource), routeFallbackUsed: routeSource === 'llm-fallback',
    } : {}) });

    const category: Category = route === 'GREETING' ? 'greeting' : route === 'LECTURE_SUMMARY' ? 'summary'
      : route === 'CONTEXTUAL_FOLLOW_UP' ? 'followup' : 'fact';
    const history = historyTurns;
    if (category === 'greeting' || category === 'summary') return { category, history, needsClarification: false };
    let retrievalQuery = application?.retrievalQuery ?? socraticTurn?.anchorQuestion ?? question;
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

    // Decide on multipart coverage before checking memory so an older partial
    // answer cannot bypass retrieval for the individual questions.
    currentStage = 'decompose-query';
    const decomposition = await (deps.decomposeQuery ?? decomposeQuery)(retrievalQuery);
    trace.setAttributes({ decompositionMode: decomposition.mode, decompositionReason: decomposition.reason });
    if (decomposition.mode === 'DECOMPOSED') {
      logger.info(`[CHAT] 🔀 Decomposed into ${decomposition.subqueries.length} subquery(ies): ${decomposition.subqueries.map(s => `"${logSafeText(s, 50)}"`).join(', ')}`);
    }

    const subQueries = decomposition.mode === 'DECOMPOSED' ? decomposition.subqueries : [];
    return {
      category, history, application, socraticTurn, standaloneQuery: retrievalQuery, subQueries,
      needsClarification: false,
      memoryEligible: route === 'FACT_QUESTION' && tutoringMode !== 'SOCRATIC' && !subQueries.length,
    };
  };

  const summary: RagNodes['summary'] = async ({ pinnedDatasetVersionId }) => {
    const summaryModule = await import('../../services/courses/lecture-summary.service');
    const getStoredSummary = deps.getStoredLectureSummary ?? summaryModule.getStoredLectureSummary;
    const getSummarySources = deps.getAllLectureChunks ?? summaryModule.getAllLectureChunks;

    currentStage = 'read-stored-summary';
    const summary = await trace.span(
      'read-stored-summary',
      () => pinnedDatasetVersionId === null ? Promise.resolve(null) : getStoredSummary(lectureId, pinnedDatasetVersionId),
      value => ({ storedSummaryHit: !!value })
    );
    if (!summary || pinnedDatasetVersionId === null) {
      finishTrace('ERROR', {
        responseStatus: 'ERROR',
        failedStage: currentStage,
        memoryResult: 'NOT_ATTEMPTED',
      });
      throw new AppError(summaryModule.LECTURE_SUMMARY_UNAVAILABLE_MESSAGE, 503);
    }

    currentStage = 'fetch-all-lecture-chunks';
    const sources = await trace.span(
      'fetch-all-lecture-chunks',
      () => getSummarySources(lectureId, pinnedDatasetVersionId),
      chunks => ({ chunkCount: chunks.length })
    );
    return { answer: summary, sources, responseStatus: 'SUMMARY_ANSWERED' };
  };

  const greeting: RagNodes['greeting'] = async ({ maskedQuestion, lectureTitle, history }) => {
    currentStage = 'generate-greeting-response';
    const generateGreeting = deps.generateGreeting ?? (async () => 'Hello! What would you like to know about this lecture?');
    const answer = await trace.span('generate-greeting-response', () => generateGreeting(maskedQuestion, lectureTitle, history),
      value => ({ answerLength: value.length }));
    return { answer, sources: [], responseStatus: 'GREETING_ANSWERED' };
  };

  const memory: RagNodes['memory'] = async ({
    maskedQuestion: question, guardrailResult, answerPromptVersion, pinnedDatasetVersionId, memoryEligible: useAnswerMemory, standaloneQuery,
  }) => {
    const piiMasked = guardrailResult.action === 'SANITIZE';
    let precomputedEmbedding: number[] | null = null;
    let memoryDatasetVersionId: number | null = null;
    let memoryResultAttr = 'NOT_ATTEMPTED';
    if (useAnswerMemory && piiMasked) {
      logger.info('[CHAT] 🛡️  Answer memory skipped: the question had PII masked');
      // memoryResult stays NOT_ATTEMPTED, as for routes that never use memory;
      // this says why, so the skip rate is measurable (rag_request_log, monitor).
      trace.setAttributes({ memorySkipReason: 'PII_MASKED' });
    }
    if (useAnswerMemory && !piiMasked) {
      currentStage = 'exact-memory-lookup';
      const lookupAnswerMemory = deps.lookupAnswerMemory ?? (await import('../../services/retrieval/rag-answer-memory.service')).lookupAnswerMemory;
      // "Give two" and "give ten" can have near-identical embeddings.
      const semanticEnabled = env.RAG_MEMORY.SEMANTIC_ENABLED && !listRequest(question);
      const memoryResult = await trace.span(
        'exact-memory-lookup', // also covers the optional semantic sub-lookup when enabled
        () => lookupAnswerMemory({
          studentId, lectureId, question, generateEmbedding, answerPromptVersion, lectureShared: true,
          datasetVersionId: pinnedDatasetVersionId,
        }, { semanticEnabled }),
        r => ({
          memoryResult: r.lookupFailed ? 'LOOKUP_FAILED' : r.hit ? (r.hit.matchType === 'EXACT' ? 'EXACT_HIT' : 'SEMANTIC_HIT') : 'MISS',
          semanticAttempted: semanticEnabled,
          matchType: r.hit?.matchType ?? null,
          matchedMemoryId: r.hit?.memoryId ?? null,
          similarity: r.hit?.similarity ?? null,
        })
      );
      memoryDatasetVersionId = memoryResult.datasetVersionId;
      memoryResultAttr = memoryResult.lookupFailed ? 'LOOKUP_FAILED' : memoryResult.hit ? (memoryResult.hit.matchType === 'EXACT' ? 'EXACT_HIT' : 'SEMANTIC_HIT') : 'MISS';

      if (memoryResult.hit) {
        return {
          answer: memoryResult.hit.answer, sources: memoryResult.hit.chunks,
          responseStatus: 'MEMORY_HIT_ANSWERED', memoryResult: memoryResultAttr, memoryHitId: memoryResult.hit.memoryId,
        };
      }

      precomputedEmbedding = memoryResult.embedding;
    }

    return {
      questionEmbedding: retrievalQueryKey(standaloneQuery) === retrievalQueryKey(question) ? precomputedEmbedding : null,
      memoryEmbedding: precomputedEmbedding, memoryDatasetVersionId, memoryResult: memoryResultAttr,
      memoryEligible: useAnswerMemory && !piiMasked,
    };
  };

  const grading = deps.gradeRetrieval ?? (deps.searchChunks ? undefined : gradeRetrieval);
  // Let the existing grader inspect one extra page of distinct, qualified
  // passages. Generation and verification keep their original context cap.
  const reviewLimit = (budget: number) => grading ? budget * 2 : budget;

  const retrieve: RagNodes['retrieve'] = async state => {
    progress('searching');
    const retrievalQuery = state.retryQuery || state.standaloneQuery;
    const attempt = (state.retrievalAttempt ?? 0) + 1;
    const expansions = state.retryExpansions ?? [];
    const candidateLimit = env.RETRIEVAL.CANDIDATE_LIMIT;
    const triedQueries = [...(state.triedQueries ?? []), retrievalQuery, ...expansions];
    const initialEmbedding = state.questionEmbedding;
    currentStage = 'generate-query-embedding';
    const embedding = (attempt === 1 ? initialEmbedding : null) ?? await trace.span(
      'generate-query-embedding', () => generateEmbedding(retrievalQuery, true),
      vec => ({ embeddingModelVersion: EMBEDDING_MODEL_VERSION, inputCharLength: retrievalQuery.length, vectorDimension: vec.length, retryCount: attempt - 1 }),
    );

    currentStage = 'vector-search';
    const search = pinnedSearch(state.pinnedDatasetVersionId);
    const candidates = await trace.span('vector-search', async () => {
      const primary = await search(embedding, lectureId, candidateLimit, retrievalQuery);
      const extra = await Promise.all(expansions.map(async text => {
        return search(await generateEmbedding(text, true), lectureId, candidateLimit, text);
      }));
      const unique = new Map<number, QnaChunk>();
      // Interleave ranks so an expansion can contribute before the pool fills.
      const rankings = [primary, ...extra];
      for (let rank = 0; rank < candidateLimit && unique.size < candidateLimit; rank++) {
        for (const list of rankings) {
          const chunk = list[rank];
          if (chunk && !unique.has(chunk.id)) unique.set(chunk.id, chunk);
          if (unique.size === candidateLimit) break;
        }
      }
      return [...unique.values()];
    }, c => ({
      [ATTR.RETRIEVAL_DOCUMENTS]: JSON.stringify(c.map((chunk, i) => ({ id: chunk.id, score: chunk.similarity ?? null, rank: i }))),
      lectureId, candidateLimit, candidateCount: c.length,
      similarityThreshold: SIMILARITY_THRESHOLD, topCosineSimilarity: c[0]?.similarity ?? null,
      lowestReturnedSimilarity: c.at(-1)?.similarity ?? null, zeroCandidateResult: !c.length, candidateIds: c.map(chunk => chunk.id).join(','),
    }));
    const update = {
      candidateCount: (state.candidateCount ?? 0) + candidates.length,
      questionEmbedding: initialEmbedding ?? embedding, retrievalAttempt: attempt, triedQueries,
      uncoveredAspects: [], unavailableAspects: [],
    };
    // On a partial match, retain the supporting material when searching for
    // the missing fact. A failed answer or a negative grade has no such support.
    const retained = state.isRelevant && !state.draft ? state.documents : [];
    if (!candidates.length) return { ...update, documents: retained,
      notFoundReason: retained.length ? undefined : 'NO_VECTOR_CANDIDATES' };
    let chunks: QnaChunk[];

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
        const { selected, dedupedAway } = dedupeAndSelect(rankedAll, reviewLimit(SINGLE_QUERY_CONTEXT_CHUNKS));
        dedupedAwayCount = dedupedAway.length;
        // dedupeAndSelect stops at the review budget before it ever reaches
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

    // Both sets already passed the floor. Keep the first search's graded
    // evidence ahead of fresh hits when deduplicating. Comparing raw scores
    // across different queries could evict every passage for the first fact.
    if (retained.length) {
      chunks = dedupeAndSelect([...retained, ...chunks], reviewLimit(SINGLE_QUERY_CONTEXT_CHUNKS)).selected;
    }
    return {
      ...update, documents: chunks,
      notFoundReason: chunks.length ? undefined : 'ALL_CANDIDATES_BELOW_RERANK_FLOOR',
    };
  };

  const retrievePart: RagNodes['retrievePart'] = async ({ partIndex, standaloneQuery, pinnedDatasetVersionId }) => {
    progress('searching');
    const result = await retrieveForSubquery(partIndex, standaloneQuery, lectureId, {
      generateEmbedding, searchChunks: pinnedSearch(pinnedDatasetVersionId), rerankChunks: rerankChunksFn,
    });
    return { subAnswers: [result] };
  };

  const merge: RagNodes['merge'] = async state => {
    currentStage = 'decomposed-retrieval';
    const { subQueries, standaloneQuery: retrievalQuery } = state;
    const attempts = new Map<number, typeof state.subAnswers[number]>();
    for (const part of state.subAnswers) {
      const previous = attempts.get(part.index);
      if (!previous) {
        attempts.set(part.index, part);
      } else {
        const combined = previous.covered || part.covered ? undefined : part.failureReason ?? previous.failureReason;
        attempts.set(part.index, { ...part, covered: previous.covered || part.covered, failureReason: combined,
          candidateCount: previous.candidateCount + part.candidateCount, reranked: [...previous.reranked, ...part.reranked] });
      }
    }
    const perSubquery = [...attempts.values()].sort((a, b) => a.index - b.index);
    const coveredSubqueryIndexes = perSubquery.filter(result => result.covered).map(result => result.index);
    const uncoveredSubqueryIndexes = perSubquery.filter(result => !result.covered).map(result => result.index);
    const contextBudget = decomposedContextBudget(subQueries.length);
    const { selectedChunks } = mergeAndSelectWithCoverage(perSubquery, coveredSubqueryIndexes, reviewLimit(contextBudget));
    const decomposedResult = { perSubquery, coveredSubqueryIndexes, uncoveredSubqueryIndexes };
    let finalCandidateCount = perSubquery.reduce((sum, part) => sum + part.candidateCount, 0);
    let chunks = selectedChunks;
    let { notFound: uncoveredAspects, unavailable: unavailableAspects } =
      splitUncoveredAspects(subQueries, uncoveredSubqueryIndexes, perSubquery);
    const triedQueries = [...new Set(state.subAnswers.map(part => part.subquery))];
    const triedKeys = new Set(triedQueries.map(retrievalQueryKey));
    const retrievalAttempt = state.retrievalAttempt ?? 1;
    const retryParts = retrievalAttempt >= maxRetrievalAttempts ? [] : perSubquery.flatMap(({ index, reranked }) => {
      const query = missedHeading(state.maskedQuestion, subQueries[index], reranked, selectedChunks.slice(0, contextBudget));
      return query && !triedKeys.has(query) ? [{ index, query }] : [];
    });
    trace.setAttributes({
      'query.decomposition.context_budget': contextBudget,
      'query.decomposition.covered_subqueries': coveredSubqueryIndexes.join(','),
      'query.decomposition.uncovered_subqueries': uncoveredSubqueryIndexes.join(','),
    });
    if (!chunks.length) {
      const empty = classifyEmptyDecomposedResult(perSubquery);
      if (empty.outcome === 'ERROR') {
        retrievalFailureReason = empty.reason;
        throw new Error(`Decomposed retrieval failed (${empty.reason}); no subquery produced evidence`);
      }
      return { documents: [], candidateCount: finalCandidateCount, notFoundReason: empty.reason,
        retrievalAttempt, uncoveredPartIndexes: uncoveredSubqueryIndexes, retryParts, triedQueries };
    }
    if (deps.runAdaptiveRetrieval && decomposedResult.uncoveredSubqueryIndexes.length > 0) {
      currentStage = 'adaptive-retrieval';
      const runAdaptive = deps.runAdaptiveRetrieval;
      const adaptiveResult = await runAdaptive(
        {
          effectiveQuery: retrievalQuery,
          lectureId,
          subqueries: subQueries,
          perSubquery: decomposedResult.perSubquery,
          coveredSubqueryIndexes: decomposedResult.coveredSubqueryIndexes,
          uncoveredSubqueryIndexes: decomposedResult.uncoveredSubqueryIndexes,
          desiredCount: contextBudget,
        },
        { generateEmbedding, searchChunks: pinnedSearch(state.pinnedDatasetVersionId), rerankChunks: rerankChunksFn }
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
          splitUncoveredAspects(subQueries, adaptiveResult.uncoveredSubqueryIndexes, decomposedResult.perSubquery));
        finalCandidateCount += adaptiveResult.iterations.reduce((sum, it) => sum + it.newChunkCount, 0);
        if (adaptiveResult.coveredSubqueryIndexes.length > decomposedResult.coveredSubqueryIndexes.length) {
          logger.info(`[CHAT] 🔁 Adaptive retrieval recovered evidence for ${adaptiveResult.coveredSubqueryIndexes.length - decomposedResult.coveredSubqueryIndexes.length} subquery(ies) (${adaptiveResult.iterations.length} iteration(s), stopReason=${adaptiveResult.stopReason})`);
        } else {
          logger.info(`[CHAT] 🔁 Adaptive retrieval made no further progress (stopReason=${adaptiveResult.stopReason})`);
        }
      }
    }
    return { documents: chunks, candidateCount: finalCandidateCount, uncoveredAspects, unavailableAspects, retryParts,
      retrievalAttempt, uncoveredPartIndexes: uncoveredSubqueryIndexes, triedQueries };
  };

  const grade: RagNodes['grade'] = async state => {
    const missingParts = [...(state.uncoveredAspects ?? []), ...(state.unavailableAspects ?? [])];
    const partCount = state.subQueries.length;
    const budget = partCount ? decomposedContextBudget(partCount) : SINGLE_QUERY_CONTEXT_CHUNKS;
    // Grade the actual request, including details dropped by the rewrite.
    const question = state.application || state.socraticTurn ? state.standaloneQuery
      : [...new Set([state.maskedQuestion, ...(partCount ? state.subQueries : [state.standaloneQuery])])].join('\n');
    const result: EvidenceGrade = grading && state.documents.length && !missingParts.length && !state.retryParts?.length
      ? await grading(question, state.documents)
      : { relevant: Boolean(state.documents.length), missing: missingParts.join(', ') };
    const documents = selectGradedEvidence(state.documents, result.supporting ?? [], budget, partCount);
    trace.setAttributes({ retrievalAttemptCount: state.retrievalAttempt, retrievalCandidateCount: state.candidateCount,
      'retrieval.reviewed_count': state.documents.length, 'retrieval.selected_ids': documents.map(chunk => chunk.id).join(',') });
    return {
      documents,
      retryForEvidence: result.complete === false && state.retrievalAttempt < maxRetrievalAttempts,
      isRelevant: result.relevant || (state.subQueries.length > 0 && state.documents.length > 0 && missingParts.length > 0),
      graderFeedback: result.missing || state.notFoundReason || '',
    };
  };

  const planRetry: RagNodes['planRetry'] = async state => {
    const plan = deps.retryQuestion ?? retryQuestion;
    const rewrite = async (question: string, verdict: string, expand: boolean) => {
      const result = await plan({ question, triedQueries: state.triedQueries, graderFeedback: verdict, expand });
      return { ...result, query: distinctRetryQuery(result.query, question, state.triedQueries) };
    };
    if (state.subQueries.length) {
      const headings = new Map(state.retryParts?.map(part => [part.index, part.query]));
      const missing = new Set([...(state.uncoveredPartIndexes ?? []), ...headings.keys()]);
      const indexes = missing.size ? [...missing] : state.subQueries.map((_, index) => index);
      const retryParts = await Promise.all(indexes.map(async index => ({
        index, query: headings.get(index) ?? (await rewrite(state.subQueries[index], state.graderFeedback, false)).query,
      })));
      return { retryParts, retrievalAttempt: (state.retrievalAttempt ?? 1) + 1 };
    }
    const question = state.application || state.socraticTurn || state.category === 'followup'
      ? state.standaloneQuery : state.maskedQuestion;
    const result = await rewrite(question, state.graderFeedback, true);
    const used = new Set([...state.triedQueries, result.query].map(retrievalQueryKey));
    const retryExpansions = [...new Set(result.expansions)].filter(value => !used.has(retrievalQueryKey(value)));
    return { retryQuery: result.query, retryExpansions };
  };

  const generate: RagNodes['generate'] = async ({
    maskedQuestion: question, documents, history: historyTurns, lectureTitle, agentProfile,
    uncoveredAspects, unavailableAspects, subQueries, socraticTurn, application, category, playbackPassage,
  }) => {
    const generateAnswer = deps.generateAnswer ?? (await import('../../services/chat/answer-generation.service')).generateAnswer;
    const contextChunks = reorderForContext(documents);
    const requestedAspects = subQueries.length && !application && !socraticTurn ? subQueries : undefined;
    const answerMode = application && tutoringMode === 'SOCRATIC' ? null : tutoringMode;
    currentStage = 'generate-grounded-answer';
    const draftAnswer = await trace.span(
      'generate-grounded-answer',
      // uncoveredAspects is only ever non-empty for a decomposed query with
      // partial coverage — see generateAnswer's doc comment in
      // answer-generation.service.ts for how it's used (a note, never merged into
      // the grounded context itself).
      async () => {
        const draft = await generateAnswer(question, contextChunks, lectureTitle, historyTurns, uncoveredAspects, 1, undefined, agentProfile, unavailableAspects, answerMode, socraticTurn, application, requestedAspects,
          category === 'fact' || category === 'explanation' ? category : undefined, playbackPassage);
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

    return { draft: draftAnswer, contextChunks };
  };

  const outputGuardrail: RagNodes['outputGuardrail'] = async state => {
    progress('processing');
    progress('verifying');
    const { maskedQuestion: question, standaloneQuery: retrievalQuery, responseStatus,
      history: historyTurns, subQueries, application, socraticTurn } = state;
    if (responseStatus && responseStatus !== 'SUMMARY_ANSWERED' && responseStatus !== 'MEMORY_HIT_ANSWERED') {
      const verdict = await finalizeFixedReply(state.answer);
      trace.setAttributes({ answerVerificationDecision: verdict.decision, answerRevisionCount: 0 });
      if (responseStatus === 'LANGUAGE_UNSUPPORTED') finishTrace('SUCCESS', { responseStatus });
      return { answer: verdict.finalAnswer, verification: verdict, revisionCount: 0 };
    }
    const chunks = responseStatus ? state.sources : state.documents;
    const contextChunks = responseStatus ? state.sources : state.contextChunks;
    const draftAnswer = responseStatus ? state.answer : state.draft;
    const uncoveredAspects = state.uncoveredAspects ?? [];
    const unavailableAspects = state.unavailableAspects ?? [];
    const requestedAspects = subQueries?.length && !application && !socraticTurn ? subQueries : undefined;
    currentStage = 'output-guardrail';
    const runGuardrail = deps.runOutputGuardrail ?? runOutputGuardrail;
    const guardrailOutcome = await runGuardrail({
      question,
      // Selective Output Format Validation reads its LIST/TABLE signals
      // from the same effective, self-contained query already used for
      // retrieval — see OutputGuardrailParams.effectiveQuery's doc comment.
      effectiveQuery: retrievalQuery && retrievalQuery !== question ? question + '\n' + retrievalQuery : question,
      uncoveredAspects,
      unavailableAspects,
      requestedAspects,
      evidenceTexts: state.playbackPassage ? [state.playbackPassage] : contextChunks.map(c => c.chunk_text),
      draftAnswer,
      requireGrounding: true,
      revisionAllowed: responseStatus !== 'SUMMARY_ANSWERED',
      socraticStage: socraticTurn?.stage,
      notFoundMessage: LECTURE_NOT_FOUND_MESSAGE,
      tutoringMode: tutoringMode === 'SOCRATIC' ? null : tutoringMode,
      application,
      recentApplicationAnswers: application ? historyTurns.map(turn => turn.answer) : undefined,
    });
    trace.setAttributes({
      answerVerificationEnabled: true,
      answerVerificationDecision: guardrailOutcome.decision,
      answerRevisionCount: guardrailOutcome.revisionCount ?? 0,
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
    if (guardrailOutcome.verificationUnavailable) return { verification: guardrailOutcome };
    if (guardrailOutcome.piiDetected) {
      logger.info(`[CHAT] 🛡️  Output guardrail: PII sanitized in final answer (${guardrailOutcome.piiCategories.join(', ')})`);
    }
    const answer = guardrailOutcome.finalAnswer;
    const isNotFoundAnswer = answer.trim() === LECTURE_NOT_FOUND_MESSAGE;
    // A positive relevance grade can still leave generation without an
    // answer. Spend only the remaining retrieval attempt, before persistence.
    if (isNotFoundAnswer && !responseStatus && state.retrievalAttempt < maxRetrievalAttempts &&
        state.isRelevant && !application && !socraticTurn && !state.playbackPassage) {
      return { retryForEvidence: true, verification: guardrailOutcome,
        graderFeedback: 'The passages did not support a verified answer. Look for a direct statement of the requested fact.' };
    }
    const applicationUnverified = application && answer === APPLICATION_UNVERIFIED_MESSAGE;
    const sources = isNotFoundAnswer || applicationUnverified ? [] : chunks;

    return {
      answer, sources, verification: guardrailOutcome, revisionCount: guardrailOutcome.revisionCount ?? 0,
      responseStatus: applicationUnverified ? 'APPLICATION_UNVERIFIED' : isNotFoundAnswer ? 'NOT_FOUND' : responseStatus || 'ANSWERED',
    };
  };

  const verificationUnavailable: RagNodes['verificationUnavailable'] = state => {
    finishTrace('ERROR', {
      responseStatus: 'ERROR',
      failedStage: 'output-guardrail',
      answerVerificationReason: state.verification.reason,
      memoryResult: state.memoryResult ?? 'NOT_ATTEMPTED',
      candidateCount: state.candidateCount,
      selectedChunkCount: state.documents?.length ?? state.sources?.length,
    });
    throw new AppError(VERIFICATION_UNAVAILABLE_MESSAGE, 503);
  };

  const persist: RagNodes['persist'] = async (state) => {
    const {
      maskedQuestion: question, answer, sources, verification: guardrailOutcome, socraticTurn,
      pinnedDatasetVersionId: pinnedVersionId, standaloneQuery: retrievalQuery, questionEmbedding,
      answerPromptVersion, memoryDatasetVersionId, candidateCount: finalCandidateCount, notFoundReason, responseStatus,
    } = state;
    let memoryResultAttr = state.memoryResult ?? 'NOT_ATTEMPTED';
    // A replacement rewinds the selected turn and every subsequent turn.
    // Return a failed edit to the editor without a turn ID, leaving the
    // previous conversation, feedback and any pending clarification intact.
    const incomplete = Boolean(guardrailOutcome?.hasUnansweredParts || state.uncoveredAspects?.length || state.unavailableAspects?.length);
    if (isRevision && (!guardrailOutcome?.verified || incomplete || responseStatus === 'NOT_FOUND' ||
        responseStatus === 'APPLICATION_UNVERIFIED' || responseStatus === 'CLARIFICATION')) {
      finishTrace('SUCCESS', { responseStatus, memoryResult: memoryResultAttr, notFoundReason,
        candidateCount: finalCandidateCount, selectedChunkCount: sources.length, revisionApplied: false });
      return {};
    }
    const chunkIds = sources.map((c: QnaChunk) => c.id);
    currentStage = 'save-chat-entry';
    const savedEntryId = await trace.span('save-chat-entry', async () => {
      const turn = { studentId, lectureId, question, answer, sourceChunkIds: chunkIds, sessionId, traceId: trace.traceId };
      if (socraticTurn && responseStatus === 'ANSWERED' && guardrailOutcome?.verified) {
        // Verified Socratic turns advance and persist atomically. No partial chat
        // row survives a stale stage or a failed database transaction.
        return saveVerifiedSocraticTurn({
          ...turn, anchorQuestion: socraticTurn.anchorQuestion, stage: socraticTurn.stage, replaceFromTurnId,
        });
      }
      if (isRevision) return saveRevisedChatEntry(turn, replaceFromTurnId);
      const id = await saveChatEntry(turn);
      await touchSession(studentId, sessionId, question);
      return id;
    }, () => ({ sourceChunkCount: chunkIds.length }));
    turnId = savedEntryId;

    // 9. Answer-memory write — FACT_QUESTION only, after a successful,
    // grounded, chunk-backed answer is already saved, AND only once output
    // verification actually passed (guardrailOutcome?.verified). A
    // conservative fallback (verification failed/timed out/never got
    // verified) must never be cached as if it were a good answer — for a
    // transient verifier failure in particular, caching that fallback
    // would keep serving "not found" for a question retrieval could
    // actually answer. Memory writes remain best-effort. Multipart questions
    // and questions with masked PII always bypass the cache.
    //
    // guardrailOutcome?.verified alone is NOT enough: the generator can
    // itself draft the exact LECTURE_NOT_FOUND_MESSAGE (SYSTEM_PROMPT rule 2,
    // when it decides the context doesn't cover the question), and the
    // groundedness verifier correctly marks that VERIFIED — a refusal makes
    // no unsupported claims, so there's nothing to flag. Without this check,
    // that self-reported "not found" gets cached as if it were a real
    // answer, and a later retrieval fix (e.g. hybrid search) that would have
    // found the real answer never gets the chance — the cached refusal keeps
    // being served instead (2026-11-03 RAG test, Finding 2 follow-up).
    if (state.memoryEligible && responseStatus === 'ANSWERED' && guardrailOutcome?.verified && !incomplete && !guardrailOutcome.piiDetected && sources.length > 0) {
      currentStage = 'write-answer-memory';
      try {
        const memoryService = await import('../../services/retrieval/rag-answer-memory.service');
        const writeAnswerMemory = deps.writeAnswerMemory ?? memoryService.writeAnswerMemory;
        // The version every retrieval in this request used. Re-reading the
        // active version here (after a failed lookup) could file the answer
        // under a dataset published mid-request, which it was not generated
        // from — and unchanged rows keep their chunk ids, so the membership
        // guard would not catch it.
        const datasetVersionId = pinnedVersionId ?? memoryDatasetVersionId;
        if (datasetVersionId === null) throw new Error('lecture has no active dataset version');
        const memoryEmbedding = state.memoryEmbedding ?? (retrievalQueryKey(retrievalQuery) === retrievalQueryKey(question) ? questionEmbedding : null)
          ?? await generateEmbedding(question, true);
        const written = await trace.span<void | boolean>(
          'write-answer-memory',
          () => writeAnswerMemory({
            studentId,
            lectureId,
            sourceChatHistoryId: savedEntryId,
            lectureShared: true,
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
        if (memoryResultAttr === 'MISS') memoryResultAttr = written === false ? 'WRITE_FAILED' : 'ENTRY_CREATED';
      } catch (err) {
        logger.warn(`[CHAT] ⚠️  Answer-memory write skipped: ${(err as Error).message}`);
        if (memoryResultAttr === 'MISS') memoryResultAttr = 'WRITE_FAILED';
      }
    }

    if (state.memoryHitId && guardrailOutcome?.verified) {
      const bump = deps.recordMemoryHit ?? (await import('../../services/retrieval/rag-answer-memory.service')).recordMemoryHit;
      await trace.span('record-memory-hit', () => bump(state.memoryHitId), () => ({ memoryId: state.memoryHitId }));
    }
    logger.info(`[CHAT] ✅ Answer saved for session #${sessionId}`);
    finishTrace('SUCCESS', {
      responseStatus,
      ...(notFoundReason ? { notFoundReason } : {}),
      memoryResult: memoryResultAttr,
      candidateCount: finalCandidateCount,
      selectedChunkCount: sources.length,
      answerCharLength: answer.length,
      ...(isContentCaptureEnabled() ? { [ATTR.OUTPUT_VALUE]: truncateContent(answer, 2000).value } : {}),
    });
    return {};
  };

  const createGraph = (checkpointer?: PostgresCheckpointer) => buildRagGraph({
    preflight, inputGuardrail, reject, queryAnalysis, socratic, greeting, summary, memory, retrieve, retrievePart,
    languageReply: () => ({ answer: REJECTION_MESSAGE_BY_REASON.NOT_ENGLISH, sources: [], responseStatus: 'LANGUAGE_UNSUPPORTED' }),
    merge, grade, planRetry, generate, outputGuardrail, verificationUnavailable, persist,
    clarify: state => {
      if (!checkpointer) return { answer: state.clarifyingQuestion, sources: [], responseStatus: 'CLARIFICATION' };
      const reply = interrupt<string, string>(state.clarifyingQuestion);
      return { maskedQuestion: state.maskedQuestion + '\nClarification: ' + reply,
        clarificationRound: 1, needsClarification: false, traceId: trace.traceId };
    },
    outOfScope: () => ({ answer: 'I can help with questions about this lecture. Please ask about its material.', sources: [], responseStatus: 'NOT_FOUND' }),
    notFound: state => ({
      answer: state.category !== 'playback' ? LECTURE_NOT_FOUND_MESSAGE
        : playback ? 'I couldn’t find a matching transcript at this point. Can you share the words or example on the slide?'
          : 'I couldn’t read the video position. Pause the lecture and ask again, or describe what’s on the slide.',
      sources: [], responseStatus: 'NOT_FOUND',
    }),
  }, checkpointer, maxRetrievalAttempts);

  return trace.runAsActive(async () => {
    let checkpoint: PostgresCheckpointer | undefined;
    let closeAs: Parameters<PostgresCheckpointer['close']>[0] = 'keep';
    try {
      const durable = deps.persistentCheckpoints ?? Object.keys(deps).length === 0;
      const restart = isRevision || playbackQuestion;
      if (durable) checkpoint = await PostgresCheckpointer.open({ studentId, lectureId, sessionId }, restart);
      const graph = createGraph(checkpoint);
      const config = checkpoint ? { configurable: { thread_id: String(sessionId) } } : undefined;
      let input: Parameters<typeof graph.invoke>[0] = { studentId, lectureId, sessionId, traceId: trace.traceId };
      if (checkpoint?.hasClarification && config && !restart) {
        const previous = await graph.getState(config);
        tutoringMode = previous.values.tutoringMode ?? null;
        await preflight(previous.values);
        const guard = await inputGuardrail(previous.values);
        if (guard.guardrailResult?.reason === 'NOT_ENGLISH') {
          finishTrace('SUCCESS', { responseStatus: 'LANGUAGE_UNSUPPORTED' });
          const reply = await finalizeFixedReply(REJECTION_MESSAGE_BY_REASON.NOT_ENGLISH);
          return { answer: reply.finalAnswer, sources: [] };
        }
        if (guard.guardrailResult?.action === 'REJECT') await reject({ ...previous.values, ...guard });
        input = new Command({ resume: guard.maskedQuestion });
      }
      const result = await graph.invoke(input, config);
      if (checkpoint && config) {
        const state = await graph.getState(config);
        const paused = state.tasks.some(task => task.interrupts?.length);
        if (paused) {
          progress('verifying');
          const verified = await finalizeFixedReply(result.clarifyingQuestion);
          const answer = verified.finalAnswer;
          await persist({ ...result, answer, sources: [], responseStatus: 'CLARIFICATION', verification: verified });
          await checkpoint.close(isRevision ? 'keep' : 'paused');
          checkpoint = undefined;
          return { answer, sources: [], turnId };
        }
        if (!isRevision || turnId !== undefined) closeAs = 'finished';
      }
      return { answer: result.answer, sources: result.sources, turnId };
    } catch (err) {
      if (err instanceof AppError) {
        // Most AppErrors are thrown right after their own finishTrace call; the
        // rest (LLM "AI model failed…", missing provider key, unknown provider,
        // lecture 404, …) are recorded here so they still count as errors.
        if (!terminalTrace) finishTrace('ERROR', { responseStatus: 'ERROR', failedStage: currentStage });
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
    } finally {
      if (checkpoint) await checkpoint.close(closeAs).catch(() => logger.warn('[RAG] Could not release chat checkpoint lease'));
      emitTrace();
    }
  });
};
