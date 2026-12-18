import { getActiveTrace } from '../../observability/tracer';
import { END, isGraphInterrupt, Send, START, StateGraph, type BaseCheckpointSaver } from '@langchain/langgraph';
import { RagState, type RagStateValue, type RagUpdate } from './state';

type Node = (state: RagStateValue) => RagUpdate | Promise<RagUpdate>;

function traced(name: string, node: Node): Node {
  return async state => {
    const trace = getActiveTrace();
    if (!trace) return node(state);
    let interrupted: unknown;
    const result = await trace.span(`graph.${name}`, async () => {
      try {
        return await node(state);
      } catch (error) {
        if (!isGraphInterrupt(error)) throw error;
        interrupted = error;
        return {};
      }
    }, update => ({
      category: update.category ?? state.category,
      attempt: update.retrievalAttempt ?? state.retrievalAttempt,
      candidateCount: update.candidateCount,
      sourceCount: update.sources?.length,
      decision: update.verification?.decision,
      suspended: Boolean(interrupted),
    }), () => interrupted ? 'SKIPPED' : 'SUCCESS');
    if (interrupted) throw interrupted;
    return result;
  };
}

export interface RagNodes {
  preflight: Node;
  inputGuardrail: Node;
  reject: Node;
  languageReply: Node;
  queryAnalysis: Node;
  socratic: Node;
  clarify: Node;
  greeting: Node;
  outOfScope: Node;
  summary: Node;
  memory: Node;
  retrieve: Node;
  retrievePart: Node;
  merge: Node;
  grade: Node;
  planRetry: Node;
  notFound: Node;
  generate: Node;
  outputGuardrail: Node;
  verificationUnavailable: Node;
  persist: Node;
}

function route(state: RagStateValue) {
  if (state.category === 'playback') return state.playbackPassage ? 'generate' : 'not_found';
  if (state.needsClarification) return 'clarify';
  if (state.category === 'greeting') return 'greeting';
  if (state.category === 'summary') return 'summary';
  if (state.category === 'out_of_scope') return 'out_of_scope';
  if (state.subQueries.length) {
    return state.subQueries.map((subquery, index) => new Send('retrieve_part', {
      lectureId: state.lectureId, pinnedDatasetVersionId: state.pinnedDatasetVersionId,
      standaloneQuery: subquery, partIndex: index,
    }));
  }
  return 'memory';
}

export function buildRagGraph(nodes: RagNodes, checkpointer?: BaseCheckpointSaver, maxRetrievalAttempts = 2) {
  return new StateGraph(RagState)
    .addNode('preflight', traced('preflight', nodes.preflight))
    .addNode('input_guardrail', traced('input_guardrail', nodes.inputGuardrail))
    .addNode('reject', traced('reject', nodes.reject))
    .addNode('language_reply', traced('language_reply', nodes.languageReply))
    .addNode('query_analysis', traced('query_analysis', nodes.queryAnalysis))
    .addNode('socratic', traced('socratic', nodes.socratic))
    .addNode('route', traced('route', () => ({})))
    .addNode('clarify', traced('clarify', nodes.clarify))
    .addNode('greeting', traced('greeting', nodes.greeting))
    .addNode('out_of_scope', traced('out_of_scope', nodes.outOfScope))
    .addNode('summary', traced('summary', nodes.summary))
    .addNode('memory', traced('memory', nodes.memory))
    .addNode('retrieve', traced('retrieve', nodes.retrieve))
    .addNode('retrieve_part', traced('retrieve_part', nodes.retrievePart))
    .addNode('merge', traced('merge', nodes.merge))
    .addNode('grade', traced('grade', nodes.grade))
    .addNode('plan_retry', traced('plan_retry', nodes.planRetry))
    .addNode('not_found', traced('not_found', nodes.notFound))
    .addNode('generate', traced('generate', nodes.generate))
    .addNode('output_guardrail', traced('output_guardrail', nodes.outputGuardrail))
    .addNode('verification_unavailable', traced('verification_unavailable', nodes.verificationUnavailable))
    .addNode('persist', traced('persist', nodes.persist))
    .addEdge(START, 'preflight')
    .addEdge('preflight', 'input_guardrail')
    .addConditionalEdges('input_guardrail', state => state.guardrailResult.reason === 'NOT_ENGLISH' ? 'language_reply'
      : state.guardrailResult.action === 'REJECT' ? 'reject'
        : state.tutoringMode === 'SOCRATIC' ? 'socratic' : 'query_analysis', ['language_reply', 'reject', 'socratic', 'query_analysis'])
    .addEdge('reject', END)
    .addEdge('socratic', 'query_analysis')
    .addEdge('language_reply', 'output_guardrail')
    .addEdge('query_analysis', 'route')
    .addConditionalEdges('route', route, ['clarify', 'greeting', 'summary', 'out_of_scope', 'memory', 'retrieve_part', 'generate', 'not_found'])
    .addConditionalEdges('memory', state => state.responseStatus === 'MEMORY_HIT_ANSWERED' ? 'output_guardrail' : 'retrieve', ['output_guardrail', 'retrieve'])
    .addEdge('retrieve_part', 'merge')
    .addEdge('merge', 'grade')
    .addEdge('retrieve', 'grade')
    .addConditionalEdges('grade', state => {
      const missingParts = state.uncoveredPartIndexes?.length || state.retryParts?.length;
      if ((!state.isRelevant || missingParts || state.retryForEvidence) && state.retrievalAttempt < maxRetrievalAttempts) return 'plan_retry';
      return state.isRelevant ? 'generate' : 'not_found';
    }, ['plan_retry', 'generate', 'not_found'])
    .addConditionalEdges('plan_retry', state => state.retryParts?.length
      ? state.retryParts.map(part => new Send('retrieve_part', {
        lectureId: state.lectureId, pinnedDatasetVersionId: state.pinnedDatasetVersionId,
        standaloneQuery: part.query, partIndex: part.index,
      }))
      : 'retrieve', ['retrieve_part', 'retrieve'])
    .addEdge('generate', 'output_guardrail')
    .addConditionalEdges('output_guardrail', state => {
      if (state.verification?.verificationUnavailable) return 'verification_unavailable';
      if (state.retryForEvidence && state.retrievalAttempt < maxRetrievalAttempts) return 'plan_retry';
      return state.responseStatus === 'LANGUAGE_UNSUPPORTED' ? END : 'persist';
    }, ['verification_unavailable', 'plan_retry', END, 'persist'])
    .addEdge('verification_unavailable', END)
    .addConditionalEdges('clarify', state => state.clarificationRound === 1 ? 'query_analysis' : 'output_guardrail', ['query_analysis', 'output_guardrail'])
    .addEdge('greeting', 'output_guardrail')
    .addEdge('out_of_scope', 'output_guardrail')
    .addEdge('summary', 'output_guardrail')
    .addEdge('not_found', 'output_guardrail')
    .addEdge('persist', END)
    .compile({ checkpointer });
}
