import { END, Send, START, StateGraph, type BaseCheckpointSaver } from '@langchain/langgraph';
import { RagState, type RagStateValue, type RagUpdate } from './state';

type Node = (state: RagStateValue) => RagUpdate | Promise<RagUpdate>;

export interface RagNodes {
  preflight: Node;
  inputGuardrail: Node;
  reject: Node;
  languageReply: Node;
  queryAnalysis: Node;
  clarify: Node;
  greeting: Node;
  outOfScope: Node;
  summary: Node;
  memory: Node;
  retrieve: Node;
  retrievePart: Node;
  merge: Node;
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

export function buildRagGraph(nodes: RagNodes, checkpointer?: BaseCheckpointSaver) {
  return new StateGraph(RagState)
    .addNode('preflight', nodes.preflight)
    .addNode('input_guardrail', nodes.inputGuardrail)
    .addNode('reject', nodes.reject)
    .addNode('language_reply', nodes.languageReply)
    .addNode('query_analysis', nodes.queryAnalysis)
    .addNode('route', () => ({}))
    .addNode('clarify', nodes.clarify)
    .addNode('greeting', nodes.greeting)
    .addNode('out_of_scope', nodes.outOfScope)
    .addNode('summary', nodes.summary)
    .addNode('memory', nodes.memory)
    .addNode('retrieve', nodes.retrieve)
    .addNode('retrieve_part', nodes.retrievePart)
    .addNode('merge', nodes.merge)
    .addNode('not_found', nodes.notFound)
    .addNode('generate', nodes.generate)
    .addNode('output_guardrail', nodes.outputGuardrail)
    .addNode('persist', nodes.persist)
    .addEdge(START, 'preflight')
    .addEdge('preflight', 'input_guardrail')
    .addConditionalEdges('input_guardrail', state => state.guardrailResult.reason === 'NOT_ENGLISH' ? 'language_reply'
      : state.guardrailResult.action === 'REJECT' ? 'reject' : 'query_analysis', ['language_reply', 'reject', 'query_analysis'])
    .addEdge('reject', END)
    .addEdge('language_reply', END)
    .addEdge('query_analysis', 'route')
    .addConditionalEdges('route', route, ['clarify', 'greeting', 'summary', 'out_of_scope', 'memory', 'retrieve_part'])
    .addConditionalEdges('memory', state => state.responseStatus === 'MEMORY_HIT_ANSWERED' ? 'persist' : 'retrieve', ['persist', 'retrieve'])
    .addEdge('retrieve_part', 'merge')
    .addConditionalEdges('merge', state => state.documents.length ? 'generate' : 'not_found', ['generate', 'not_found'])
    .addConditionalEdges('retrieve', state => state.documents.length ? 'generate' : 'not_found', ['generate', 'not_found'])
    .addEdge('generate', 'output_guardrail')
    .addEdge('output_guardrail', 'persist')
    .addConditionalEdges('clarify', state => state.clarificationRound === 1 ? 'query_analysis' : 'persist', ['query_analysis', 'persist'])
    .addEdge('greeting', 'persist')
    .addEdge('out_of_scope', 'persist')
    .addEdge('summary', 'persist')
    .addEdge('not_found', 'persist')
    .addEdge('persist', END)
    .compile({ checkpointer });
}
