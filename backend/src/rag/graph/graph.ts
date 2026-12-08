import { END, Send, START, StateGraph, type BaseCheckpointSaver } from '@langchain/langgraph';
import { RagState, type RagStateValue, type RagUpdate } from './state';

type Node = (state: RagStateValue) => RagUpdate | Promise<RagUpdate>;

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
  persist: Node;
}

function route(state: RagStateValue) {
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
    .addNode('preflight', nodes.preflight)
    .addNode('input_guardrail', nodes.inputGuardrail)
    .addNode('reject', nodes.reject)
    .addNode('language_reply', nodes.languageReply)
    .addNode('query_analysis', nodes.queryAnalysis)
    .addNode('socratic', nodes.socratic)
    .addNode('route', () => ({}))
    .addNode('clarify', nodes.clarify)
    .addNode('greeting', nodes.greeting)
    .addNode('out_of_scope', nodes.outOfScope)
    .addNode('summary', nodes.summary)
    .addNode('memory', nodes.memory)
    .addNode('retrieve', nodes.retrieve)
    .addNode('retrieve_part', nodes.retrievePart)
    .addNode('merge', nodes.merge)
    .addNode('grade', nodes.grade)
    .addNode('plan_retry', nodes.planRetry)
    .addNode('not_found', nodes.notFound)
    .addNode('generate', nodes.generate)
    .addNode('output_guardrail', nodes.outputGuardrail)
    .addNode('persist', nodes.persist)
    .addEdge(START, 'preflight')
    .addEdge('preflight', 'input_guardrail')
    .addConditionalEdges('input_guardrail', state => state.guardrailResult.reason === 'NOT_ENGLISH' ? 'language_reply'
      : state.guardrailResult.action === 'REJECT' ? 'reject'
        : state.tutoringMode === 'SOCRATIC' ? 'socratic' : 'query_analysis', ['language_reply', 'reject', 'socratic', 'query_analysis'])
    .addEdge('reject', END)
    .addEdge('socratic', 'query_analysis')
    .addEdge('language_reply', 'output_guardrail')
    .addEdge('query_analysis', 'route')
    .addConditionalEdges('route', route, ['clarify', 'greeting', 'summary', 'out_of_scope', 'memory', 'retrieve_part'])
    .addConditionalEdges('memory', state => state.responseStatus === 'MEMORY_HIT_ANSWERED' ? 'output_guardrail' : 'retrieve', ['output_guardrail', 'retrieve'])
    .addEdge('retrieve_part', 'merge')
    .addEdge('merge', 'grade')
    .addEdge('retrieve', 'grade')
    .addConditionalEdges('grade', state => {
      const missingParts = state.uncoveredPartIndexes?.length;
      if ((!state.isRelevant || missingParts) && state.retrievalAttempt < maxRetrievalAttempts) return 'plan_retry';
      return state.isRelevant ? 'generate' : 'not_found';
    }, ['plan_retry', 'generate', 'not_found'])
    .addConditionalEdges('plan_retry', state => state.retryParts?.length
      ? state.retryParts.map(part => new Send('retrieve_part', {
        lectureId: state.lectureId, pinnedDatasetVersionId: state.pinnedDatasetVersionId,
        standaloneQuery: part.query, partIndex: part.index,
      }))
      : 'retrieve', ['retrieve_part', 'retrieve'])
    .addEdge('generate', 'output_guardrail')
    .addConditionalEdges('output_guardrail', state => state.responseStatus === 'LANGUAGE_UNSUPPORTED' ? END : 'persist', [END, 'persist'])
    .addConditionalEdges('clarify', state => state.clarificationRound === 1 ? 'query_analysis' : 'output_guardrail', ['query_analysis', 'output_guardrail'])
    .addEdge('greeting', 'output_guardrail')
    .addEdge('out_of_scope', 'output_guardrail')
    .addEdge('summary', 'output_guardrail')
    .addEdge('not_found', 'output_guardrail')
    .addEdge('persist', END)
    .compile({ checkpointer });
}
