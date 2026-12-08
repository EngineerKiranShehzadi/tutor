import assert from 'node:assert/strict';
import { Command, MemorySaver, interrupt } from '@langchain/langgraph';
import { AppError } from '../middleware/errorHandler';
import { RequestTrace } from '../observability/tracer';
import { finalizeFixedReply } from '../rag/guardrails/output/output-guardrail.service';
import { buildRagGraph, type RagNodes } from '../rag/graph/graph';
import type { Category } from '../rag/graph/state';
import type { QnaChunk } from '../types';

const chunk: QnaChunk = {
  id: 7, lecture_id: 3, topic: null, question: 'Source question',
  answer: 'Only the lecture evidence.', chunk_text: 'Only the lecture evidence.',
  start_time: null, end_time: null, keywords: null,
};
const initial = { studentId: 'student', lectureId: 3, sessionId: 2, traceId: 'trace' };

function harness(options: { category?: Category; unsafe?: boolean; clarify?: boolean; multipart?: boolean;
  firstPassMiss?: boolean; noEvidence?: boolean; verifierDown?: boolean } = {}) {
  const visits: { part: number; query: string }[] = [];
  const tried: string[] = [];
  let generations = 0;
  let writes = 0;
  const answer = (text: string) => ({ answer: text, sources: [], responseStatus: text });
  const checkpointer = options.clarify ? new MemorySaver() : undefined;
  const nodes: RagNodes = {
    preflight: () => ({ pinnedDatasetVersionId: 5 }),
    inputGuardrail: () => ({ guardrailResult: { action: options.unsafe ? 'REJECT' : 'ALLOW' }, maskedQuestion: 'Question' }),
    reject: () => { throw new AppError('Rejected', 400); },
    languageReply: () => answer('language'),
    queryAnalysis: state => ({
      category: options.category ?? 'fact', needsClarification: Boolean(options.clarify && !state.clarificationRound),
      clarifyingQuestion: 'Which topic?', standaloneQuery: state.clarificationRound ? state.maskedQuestion : 'First query',
      subQueries: options.multipart ? ['first part', 'second part'] : [],
    }),
    socratic: () => ({}),
    clarify: state => ({ maskedQuestion: state.maskedQuestion + ' ' + interrupt<string, string>(state.clarifyingQuestion),
      clarificationRound: 1, needsClarification: false }),
    greeting: () => answer('greeting'),
    outOfScope: () => answer('out_of_scope'),
    summary: () => answer('summary'),
    memory: () => ({}),
    retrieve: state => {
      const query = state.retryQuery ?? state.standaloneQuery;
      tried.push(query);
      const relevant = !options.noEvidence && (!options.firstPassMiss || tried.length > 1);
      return { retrievalAttempt: tried.length, triedQueries: tried.slice(), documents: relevant ? [chunk] : [] };
    },
    retrievePart: state => {
      visits.push({ part: state.partIndex, query: state.standaloneQuery });
      assert.equal(state.pinnedDatasetVersionId, 5);
      return { subAnswers: [{ index: state.partIndex, subquery: state.standaloneQuery, candidateCount: 1, reranked: [chunk], covered: true }] };
    },
    merge: state => {
      assert.equal(state.subAnswers.length, 2);
      return { documents: [chunk], retrievalAttempt: 1 };
    },
    grade: state => ({ isRelevant: Boolean(state.documents.length), graderFeedback: 'Missing source' }),
    planRetry: state => {
      assert.equal(state.graderFeedback, 'Missing source');
      assert.equal(state.triedQueries.length, 1);
      return { retryQuery: 'Second distinct query' };
    },
    notFound: () => answer('not_found'),
    generate: () => { generations++; return { draft: 'draft' }; },
    outputGuardrail: async state => {
      if (options.verifierDown) return { verification: { ...await finalizeFixedReply(''), verified: false,
        decision: null, reason: 'VERIFIER_PROVIDER_ERROR', verificationUnavailable: true } };
      return state.draft ? { answer: 'Verified answer', sources: state.documents, responseStatus: 'ANSWERED' } : {};
    },
    verificationUnavailable: () => { throw new AppError('Verifier unavailable', 503); },
    persist: () => { writes++; return {}; },
  };
  return { graph: buildRagGraph(nodes, checkpointer), visits, tried, counts: () => ({ generations, writes }) };
}

async function main() {
  for (const category of ['greeting', 'out_of_scope', 'summary'] as const) {
    const setup = harness({ category });
    assert.equal((await setup.graph.invoke(initial)).answer, category);
    assert.deepEqual(setup.counts(), { generations: 0, writes: 1 });
  }
  const unsafe = harness({ unsafe: true });
  await assert.rejects(() => unsafe.graph.invoke(initial), { statusCode: 400 });
  assert.equal(unsafe.counts().writes, 0);

  const multipart = harness({ multipart: true });
  const trace = new RequestTrace('test-graph');
  await trace.runAsActive(() => multipart.graph.invoke(initial));
  assert.deepEqual(multipart.visits.sort((a, b) => a.part - b.part), [{ part: 0, query: 'first part' }, { part: 1, query: 'second part' }]);
  const spans = trace.end('SUCCESS', {}).spans.map(span => span.name);
  assert.ok(spans.includes('graph.merge') && spans.includes('graph.persist'));
  assert.equal(spans.filter(name => name === 'graph.retrieve_part').length, 2);

  const retry = harness({ firstPassMiss: true });
  assert.equal((await retry.graph.invoke(initial)).answer, 'Verified answer');
  assert.deepEqual(retry.tried, ['First query', 'Second distinct query']);
  const absent = harness({ noEvidence: true });
  assert.equal((await absent.graph.invoke(initial)).answer, 'not_found');
  assert.equal(absent.counts().generations, 0);

  const clarification = harness({ clarify: true });
  const thread = { configurable: { thread_id: 'clarification-fixture' } };
  await clarification.graph.invoke(initial, thread);
  assert.equal(clarification.counts().writes, 0);
  assert.equal((await clarification.graph.getState(thread)).next[0], 'clarify');
  await clarification.graph.invoke(new Command({ resume: 'The workshop procedure' }), thread);
  assert.deepEqual(clarification.tried, ['Question The workshop procedure']);
  assert.equal(clarification.counts().writes, 1);

  const unavailable = harness({ verifierDown: true });
  await assert.rejects(() => unavailable.graph.invoke(initial), { statusCode: 503 });
  assert.equal(unavailable.counts().writes, 0);
  console.log('Graph safety, routing, fan-out, retry, clarification and verification failure checks passed');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
