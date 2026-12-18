import { Annotation } from '@langchain/langgraph';
import type { LectureAgentProfile, QnaChunk } from '../../types';
import type { NotFoundReason } from '../../observability/types';
import type { ConversationTurn } from '../../services/chat/answer-generation.service';
import type { ConceptApplication } from '../../services/tutoring/concept-application.service';
import type { TutoringMode } from '../../services/tutoring/tutoring-mode.service';
import type { SocraticStage } from '../../services/tutoring/socratic-state.service';
import type { InputGuardrailResult } from '../guardrails/input/types/input-guardrail.types';
import type { OutputGuardrailResult } from '../guardrails/output/answer-verification.types';
import type { SubqueryRetrievalOutcome } from '../query-processing/retrieval/decomposed-retrieval.service';

export type Category = 'greeting' | 'fact' | 'explanation' | 'summary' | 'followup' | 'playback' | 'out_of_scope' | 'unsafe';

export const RagState = Annotation.Root({
  studentId: Annotation<string>(),
  lectureId: Annotation<number>(),
  sessionId: Annotation<number>(),
  traceId: Annotation<string>(),
  lectureTitle: Annotation<string>(),
  pinnedDatasetVersionId: Annotation<number | null>(),
  agentProfile: Annotation<LectureAgentProfile>(),
  answerPromptVersion: Annotation<string>(),
  maskedQuestion: Annotation<string>(),
  guardrailResult: Annotation<InputGuardrailResult>(),
  history: Annotation<ConversationTurn[]>(),
  category: Annotation<Category>(),
  playbackPassage: Annotation<string | null>(),
  needsClarification: Annotation<boolean>(),
  clarificationRound: Annotation<number>(),
  tutoringMode: Annotation<TutoringMode | null>(),
  clarifyingQuestion: Annotation<string>(),
  application: Annotation<ConceptApplication | undefined>(),
  socraticTurn: Annotation<{ stage: SocraticStage; anchorQuestion: string } | undefined>(),
  standaloneQuery: Annotation<string>(),
  subQueries: Annotation<string[]>(),
  partIndex: Annotation<number>(),
  subAnswers: Annotation<SubqueryRetrievalOutcome[]>({
    reducer: (previous, next) => previous.concat(next),
    default: () => [],
  }),
  retrievalAttempt: Annotation<number>(),
  triedQueries: Annotation<string[]>(),
  retryQuery: Annotation<string>(),
  retryExpansions: Annotation<string[]>(),
  retryParts: Annotation<{ index: number; query: string }[]>(),
  uncoveredPartIndexes: Annotation<number[]>(),
  graderFeedback: Annotation<string>(),
  retryForEvidence: Annotation<boolean>(),
  documents: Annotation<QnaChunk[]>(),
  contextChunks: Annotation<QnaChunk[]>(),
  isRelevant: Annotation<boolean>(),
  candidateCount: Annotation<number>(),
  notFoundReason: Annotation<NotFoundReason | undefined>(),
  uncoveredAspects: Annotation<string[]>(),
  unavailableAspects: Annotation<string[]>(),
  questionEmbedding: Annotation<number[] | null>(),
  memoryDatasetVersionId: Annotation<number | null>(),
  memoryResult: Annotation<string>(),
  memoryHitId: Annotation<number>(),
  memoryEmbedding: Annotation<number[] | null>(),
  memoryEligible: Annotation<boolean>(),
  draft: Annotation<string>(),
  verification: Annotation<OutputGuardrailResult>(),
  revisionCount: Annotation<number>(),
  responseStatus: Annotation<string>(),
  answer: Annotation<string>(),
  sources: Annotation<QnaChunk[]>(),
});

export type RagStateValue = typeof RagState.State;
export type RagUpdate = Partial<RagStateValue>;
