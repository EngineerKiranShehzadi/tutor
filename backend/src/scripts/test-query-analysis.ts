import assert from 'node:assert/strict';
import { env } from '../config/env';
import { resolveLlmProvider } from '../llm/llm-provider.resolver';
import { analyzeQuery, parseQueryAnalysis, type AnalysisInput } from '../rag/graph/query-analysis';
import { planSearchParts } from '../rag/query-processing/decomposition/explicit-parts';
import { listSearchQuery } from '../rag/query-processing/retrieval/list-query';
import { gradeRetrieval, missedHeading, selectGradedEvidence } from '../rag/graph/retrieval-analysis';
import { mergeAndSelectWithCoverage } from '../rag/query-processing/retrieval/decomposed-retrieval.service';
import type { QnaChunk } from '../types';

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
    sub_queries: ['Verification steps', 'When to verify'],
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
    assert.deepEqual(result.subQueries, ['Verification steps', 'When to verify']);
    assert.equal(calls, 1);
    assert.equal(parseQueryAnalysis('{"category":"unsafe"}', input), null);
    provider.generate = async () => { throw new Error('offline'); };
    const fallback = await analyzeQuery(input);
    assert.equal(fallback.category, 'fact');
    assert.equal(fallback.standaloneQuery, input.question);
    assert.equal(fallback.source, 'llm-fallback');
    assert.equal(fallback.subQueries.length, 2);

    const manual = 'can you give three uses of text generation from the lecture';
    const focused = 'use cases of text generation';
    const noisy = 'Three uses of text generation presented in Lecture 4, Prompt Engineering Techniques for Text Generation';
    const single = JSON.stringify({ ...JSON.parse(response), category: 'fact', sub_queries: [], standalone_query: noisy });
    for (const question of [manual, 'Can you give three uses of text generation from the lecture?',
      'List 3 use cases of text generation.', 'Name two applications of text generation.',
      'What are the 10 popular use cases of text generation?', 'Can you list 12 use cases for text generation from this lecture?']) {
      const planned = parseQueryAnalysis(single, { ...input, question });
      assert.equal(planned?.standaloneQuery, focused, question);
      assert.deepEqual(planned?.subQueries, []);
      assert.equal((await analyzeQuery({ ...input, question })).standaloneQuery, focused, question);
    }
    const typo = manual.replace('text', 'tax');
    assert.equal(listSearchQuery(typo, noisy, manual), focused);
    assert.equal(listSearchQuery(typo, noisy), 'use cases of tax generation');
    assert.equal(listSearchQuery(manual.replace('text', 'image'), noisy, manual), 'use cases of image generation');
    assert.equal(listSearchQuery('Name three benefits of IPv6', ''), 'benefits of IPv6');
    assert.equal(listSearchQuery('Give me two features of ChatGPT-4', ''), 'features of ChatGPT-4');
    for (const question of ['What are its uses?', 'Give three uses of it', 'What are 3 laws of motion?',
      'Give two benefits of solar power and explain its cost', 'List 3 use cases of this technique']) {
      assert.equal(listSearchQuery(question, ''), undefined, question);
    }
    for (const name of ['Adil', 'Adwel', 'Adeel']) {
      const question = 'where did Dr ' + name + ' earn his PhD and what did he specialised in and also tell me about his publications and supervision';
      const parts = (await analyzeQuery({ ...input, question })).subQueries;
      assert.equal(parts.length, 4);
      assert.match(parts[0], /PhD/);
      assert.match(parts[1], /specialised/);
      assert.deepEqual(parts.slice(-2), ['publications', 'supervision']);
    }
    const compound = 'When did the lab open, who runs it, and tell me about its grants and projects?';
    const missed = parseQueryAnalysis(JSON.stringify({ ...JSON.parse(response), sub_queries: ['Lab opening', 'Director'] }),
      { ...input, question: compound });
    assert.deepEqual(missed?.subQueries, ['When did the lab open', 'who runs it', 'grants', 'projects']);
    assert.deepEqual(planSearchParts('Explain neural networks and also describe decision trees', []),
      ['Explain neural networks', 'describe decision trees']);
    assert.deepEqual(planSearchParts('What is entropy? How is it measured? Why does it matter?', []),
      ['What is entropy', 'How is it measured', 'Why does it matter']);
    assert.deepEqual(planSearchParts('List the fees, deadlines, and requirements.', []), ['fees', 'deadlines', 'requirements']);
    assert.deepEqual(planSearchParts('Tell me about the course aims and course learning outcomes.', []),
      ['course aims', 'course learning outcomes']);
    for (const single of ['Compare cats and dogs', 'Explain research and development', 'What is machine learning?',
      'How does this work and why?', 'Tell me about the relationship between force and mass', 'What is a bit? What is a bit?']) {
      assert.deepEqual(planSearchParts(single, []), [], single);
    }
    assert.deepEqual(planSearchParts('One topic', ['Cost', ' cost? ', 'COST']), []);
    assert.deepEqual(planSearchParts('Five topics', ['One', 'Two', 'Three', 'Four', 'Five']),
      ['One', 'Two', 'Three', 'Four and Five']);
    const passage = (id: number, answer: string, rerankScore: number): QnaChunk => ({
      id, lecture_id: 1, topic: null, question: 'Document', answer, chunk_text: answer, rerankScore,
      keywords: null, start_time: null, end_time: null,
    });
    const lab = passage(1, 'Lab history', .99);
    const grants = passage(2, 'Grants\nNational awards', .42);
    assert.equal(missedHeading(compound, 'Lab grants', [lab, grants], [lab]), 'grants');
    assert.equal(missedHeading(compound, 'Lab opening', [lab, grants], [lab]), undefined);
    assert.equal(missedHeading(compound, 'Lab grants', [lab, grants], [lab, grants]), undefined);
    assert.equal(missedHeading('What is the lab?', 'Lab grants', [grants], [lab]), undefined);
    const { selectedChunks } = mergeAndSelectWithCoverage([
      { index: 0, reranked: [lab, passage(3, 'Other lab', .95), grants] },
      { index: 1, reranked: [{ ...grants, rerankScore: .68 }, { ...lab, rerankScore: .12 }] },
    ], [0, 1], 2);
    assert.deepEqual(selectedChunks.map(chunk => chunk.id), [1, 2]);
    const pool = [...selectedChunks, passage(3, 'Summary', .75), passage(4, 'Date of opening', .6)];
    assert.deepEqual(selectGradedEvidence(pool, [4, 3], 3, 2).map(c => c.id), [1, 2, 4]);
    assert.deepEqual(selectGradedEvidence(pool, [0, 99, 1.5, -1], 2).map(c => c.id), [1, 2]);
    const grader = resolveLlmProvider(env.LLM.RETRIEVAL_ANALYSIS.PROVIDER);
    const originalGrade = grader.generate;
    try {
      const partial = { relevant: true, complete: false, supporting: [4], missing: 'Closing date' };
      grader.generate = async request => ({
        raw: JSON.stringify(partial), model: request.model, provider: grader.name,
      });
      assert.deepEqual(await gradeRetrieval('When did it open and close?', pool), partial);
      grader.generate = async () => { throw new Error('offline'); };
      assert.deepEqual(await gradeRetrieval('When did it open?', pool), { relevant: true, missing: '' });
      assert.equal((await gradeRetrieval('When did it open?', [])).relevant, false);
    } finally {
      grader.generate = originalGrade;
    }
  } finally {
    provider.generate = original;
  }
  console.log('Structured query analysis checks passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
