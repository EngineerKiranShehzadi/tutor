import assert from 'node:assert/strict';
import { env } from '../config/env';
import { resolveLlmProvider } from '../llm/llm-provider.resolver';
import { analyzeQuery, parseQueryAnalysis, type AnalysisInput } from '../rag/graph/query-analysis';

async function main() {
  const input: AnalysisInput = {
    question: 'What are its steps, and when should I use it?',
    lectureTitle: 'Verification', lectureScope: 'Checking lecture claims against evidence',
    history: [{ question: 'What is source verification?', answer: 'It compares claims with evidence.' }],
    clarificationAllowed: true,
  };
  const response = JSON.stringify({
    category: 'followup', needs_clarification: false, clarifying_question: '',
    standalone_query: 'What are the steps of source verification, and when should it be used?',
    sub_queries: ['Verification steps', 'When to verify', 'Example', 'Ignored fourth query'],
    example_scenario: '', include_framework: false,
  });
  const provider = resolveLlmProvider(env.LLM.QUERY_ROUTER.PROVIDER);
  const original = provider.generate;
  let calls = 0;
  provider.generate = async request => {
    calls++;
    assert.ok(request.responseSchema);
    assert.match(request.userPrompt, /source verification/);
    return { raw: response, model: request.model, provider: provider.name };
  };
  try {
    assert.equal((await analyzeQuery({ ...input, question: 'Hi there!' })).category, 'greeting');
    assert.equal((await analyzeQuery({ ...input, question: 'Summarize this lecture' })).category, 'summary');
    assert.equal(calls, 0);
    const result = await analyzeQuery(input);
    assert.equal(result.category, 'followup');
    assert.equal(result.subQueries.length, 3);
    assert.equal(calls, 1);
    assert.equal(parseQueryAnalysis('{"category":"unsafe"}', input), null);
    provider.generate = async () => { throw new Error('offline'); };
    const fallback = await analyzeQuery(input);
    assert.equal(fallback.category, 'fact');
    assert.equal(fallback.standaloneQuery, input.question);
    assert.equal(fallback.source, 'llm-fallback');
  } finally {
    provider.generate = original;
  }
  console.log('Structured query analysis checks passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
