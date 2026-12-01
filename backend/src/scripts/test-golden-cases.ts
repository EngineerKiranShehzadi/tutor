/**
 * Golden case bank + RAG benchmark import checks.
 *
 * Pure unit tests: `../config/database` is replaced in the require cache with an
 * in-memory fake BEFORE the services load, so nothing here connects to
 * PostgreSQL and no row is ever read or written.
 *
 * Usage: node_modules/.bin/ts-node --transpile-only src/scripts/test-golden-cases.ts
 */
import { strict as assert } from 'assert';
import { createHash } from 'crypto';
import Module from 'module';

type Row = Record<string, any>;
const calls: { sql: string; params: unknown[] }[] = [];

// Fake corpus: lecture 2 owns version 8 (chunks 101–103); lecture 4 owns version 16 (chunk 201).
const versions = new Map<number, number>([[8, 2], [16, 4]]);
const versionStatuses = new Map<number, string>([[8, 'SUPERSEDED'], [16, 'ACTIVE']]);
const versionChunks = new Map<number, Set<number>>([[8, new Set([101, 102, 103])], [16, new Set([201])]]);
const draftSources = new Map<number, Row[]>();
const cases = new Map<number, Row>();
let nextId = 1;
const baseRow = (r: Row): Row => ({
  expected_answer: null, source_chunk_ids: [], reviewed_by: null, reviewed_at: null,
  created_at: new Date('2026-11-20T00:00:00Z'), ...r,
});
cases.set(nextId, baseRow({
  id: nextId++, case_key: 'L2-V8-aaaaaaaa', lecture_id: 2, dataset_version_id: 8,
  question: 'What is prompt engineering?', expected_chunk_ids: [101], category: 'factual',
  answerable: true, review_status: 'DRAFT', generation_method: 'DETERMINISTIC_CHUNK',
}));

async function fakeQuery(sql: string, params: unknown[] = []): Promise<{ rows: Row[]; rowCount?: number }> {
  calls.push({ sql, params });
  const s = sql.replace(/\s+/g, ' ');
  if (s.includes('FROM dataset_versions WHERE id = $1 AND lecture_id = $2')) {
    return { rows: versions.get(params[0] as number) === params[1] ? [{ ok: 1 }] : [] };
  }
  if (s.includes('FROM dataset_versions v JOIN lectures l')) {
    return { rows: versions.get(params[0] as number) === params[1]
      ? [{ title: 'Fixture lecture', version_no: 1, status: versionStatuses.get(params[0] as number) }] : [] };
  }
  if (s.includes('FROM golden_benchmark_cases g JOIN dataset_versions v')) {
    return { rows: [...versions].flatMap(([datasetVersionId, lectureId]) => {
      const approved = [...cases.values()].filter(row => row.dataset_version_id === datasetVersionId
        && row.lecture_id === lectureId && row.review_status === 'APPROVED');
      if (!approved.length) return [];
      const answerable = approved.filter(row => row.answerable).length;
      return [{
        lectureId, title: 'Fixture lecture', datasetVersionId, versionNo: 1, status: versionStatuses.get(datasetVersionId),
        caseCount: approved.length, answerable, unsupported: approved.length - answerable,
      }];
    }) };
  }
  if (s.includes('FROM golden_benchmark_cases g LEFT JOIN users')) {
    return { rows: [...cases.values()]
      .filter(c => c.dataset_version_id === params[0] && c.review_status === 'APPROVED')
      .map(c => ({ ...c, reviewer_label: 'faculty' })) };
  }
  if (s.includes('SELECT COUNT(*) AS members') && s.includes('bad_dims')) {
    return { rows: [{ members: '3', wrong_model: '0', no_vec: '0', bad_dims: '0', bad_vec: '0' }] };
  }
  if (s.includes('FROM dataset_version_chunks') && (s.includes('GROUP BY qa_id') || s.includes('ORDER BY random()'))) {
    return { rows: [] };
  }
  if (s.includes('GROUP BY c.qa_id')) {
    return { rows: draftSources.get(params[0] as number) ?? [] };
  }
  if (s.includes('FROM dataset_version_chunks') && s.includes('ANY($2::int[])')) {
    const set = versionChunks.get(params[0] as number) ?? new Set<number>();
    return { rows: (params[1] as number[]).filter(id => set.has(id)).map(chunk_id => ({ chunk_id })) };
  }
  if (s.startsWith('INSERT INTO golden_benchmark_cases') && s.includes('jsonb_to_recordset')) {
    const [lecture, version, payload] = params as [number, number, string];
    let rowCount = 0;
    for (const draft of JSON.parse(payload) as Row[]) {
      if ([...cases.values()].some(c => c.dataset_version_id === version && c.case_key === draft.case_key)) continue;
      const id = nextId++;
      cases.set(id, baseRow({
        id, case_key: draft.case_key, lecture_id: lecture, dataset_version_id: version,
        question: draft.question, expected_answer: draft.answer, expected_chunk_ids: draft.chunk_ids,
        category: 'factual', answerable: true, review_status: 'DRAFT', generation_method: 'DETERMINISTIC_CHUNK',
      }));
      rowCount++;
    }
    return { rows: [], rowCount };
  }
  if (s.startsWith('INSERT INTO golden_benchmark_cases')) {
    const [key, lec, ver, question, answer, expected, category, answerable, method] = params as any[];
    if ([...cases.values()].some(c => c.dataset_version_id === ver && c.case_key === key)) return { rows: [] };
    const row = baseRow({
      id: nextId++, case_key: key, lecture_id: lec, dataset_version_id: ver, question,
      expected_answer: answer, expected_chunk_ids: expected, category, answerable,
      review_status: 'DRAFT', generation_method: method,
    });
    cases.set(row.id, row);
    return { rows: [row] };
  }
  if (s.startsWith('SELECT * FROM golden_benchmark_cases WHERE id = $1')) {
    const r = cases.get(params[0] as number);
    return { rows: r ? [r] : [] };
  }
  if (s.includes('FROM golden_benchmark_cases WHERE dataset_version_id = $1') && s.includes('ORDER BY id LIMIT')) {
    const filter = /review_status = \$(\d+)/.exec(s);
    const cursor = /id > \$(\d+)/.exec(s);
    const rows = [...cases.values()].filter(row =>
      row.dataset_version_id === params[0]
      && (!filter || row.review_status === params[Number(filter[1]) - 1])
      && (!cursor || row.id > Number(params[Number(cursor[1]) - 1]))
    );
    return { rows: rows.sort((a, b) => a.id - b.id).slice(0, Number(params[params.length - 1])) };
  }
  if (s.startsWith('UPDATE golden_benchmark_cases')) {
    const [id, status, question, category, answerable, expected, reviewer] = params as any[];
    const r = { ...cases.get(id)!, review_status: status, question, category, answerable,
      expected_chunk_ids: expected, reviewed_by: reviewer, reviewed_at: new Date() };
    cases.set(id, r);
    return { rows: [r] };
  }
  if (s.startsWith('INSERT INTO rag_benchmark_runs')) {
    const [label, , , caseCount, answerable, unsupported, lv, metrics] = params as any[];
    return { rows: [{ id: 1, label, case_count: caseCount, answerable_count: answerable,
      unsupported_count: unsupported, lecture_versions: JSON.parse(lv), metrics: JSON.parse(metrics),
      created_at: new Date() }] };
  }
  throw new Error('Unexpected SQL in fake: ' + s.slice(0, 120));
}

// Prime the require cache so services import the fake, never the real pool.
const dbPath = require.resolve('../config/database');
const fake = new Module(dbPath);
fake.filename = dbPath;
fake.loaded = true;
fake.exports = { query: fakeQuery, default: { end: async () => undefined } };
require.cache[dbPath] = fake;

// eslint-disable-next-line @typescript-eslint/no-var-requires
const golden = require('../services/evaluation/golden-case.service');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const bench = require('../services/evaluation/rag-benchmark-report.service');

const status = async (p: Promise<unknown>): Promise<number | 'ok'> => {
  try { await p; return 'ok'; } catch (e: any) { return e?.statusCode ?? -1; }
};

let passed = 0;
const tests: [string, () => Promise<void>][] = [];
const test = (name: string, fn: () => Promise<void>) => tests.push([name, fn]);

test('draft generation inserts a whole version in one write and preserves existing reviews', async () => {
  versions.set(18, 6);
  draftSources.set(18, Array.from({ length: 48 }, (_, i) => ({
    qa_id: `qa-${i}`, question: `  What is benchmark case ${i}?  `,
    answer: 'An answer', chunk_ids: [301 + i],
  })));
  const before = calls.length;
  const first = await golden.generateDraftCases(6, 18);
  assert.deepEqual(first, { lectureId: 6, datasetVersionId: 18, candidateChunks: 48, created: 48, skipped: 0 });
  assert.equal(calls.slice(before).filter(c => c.sql.includes('INSERT INTO golden_benchmark_cases')).length, 1);
  const one = [...cases.values()].find(c => c.dataset_version_id === 18)!;
  await golden.reviewGoldenCase('admin-1', one.id, { status: 'APPROVED', question: 'A reviewed question?' });
  const second = await golden.generateDraftCases(6, 18);
  assert.equal(second.created, 0);
  assert.equal(second.skipped, 48);
  assert.equal(cases.get(one.id)!.review_status, 'APPROVED');
  assert.equal(cases.get(one.id)!.question, 'A reviewed question?');
});

test('compact case pages honor the version, status, and cursor without loading answers', async () => {
  const firstPage = await golden.listGoldenCaseSummaries(18, 'DRAFT', 3);
  const secondPage = await golden.listGoldenCaseSummaries(18, 'DRAFT', 3, firstPage[2].id);
  assert.equal(firstPage.length, 3);
  assert.equal(secondPage.length, 3);
  assert(secondPage[0].id > firstPage[2].id);
  assert(secondPage.every((row: Row) => row.reviewStatus === 'DRAFT' && row.caseKey.startsWith('L6-V18-')));
  assert.equal('expectedAnswer' in firstPage[0], false);
  assert.doesNotMatch(calls[calls.length - 1].sql, /SELECT \*|expected_answer|generation_metadata/);
  assert.equal(await status(golden.listGoldenCaseSummaries(18, 'DRAFT', 3, 0)), 400);
});

// ── Manual cases (the only way to add an unsupported case to the bank) ──
test('createGoldenCase is exported', async () => {
  assert.equal(typeof golden.createGoldenCase, 'function');
});

test('creates an unsupported DRAFT case with no evidence', async () => {
  const c = await golden.createGoldenCase('admin-1', {
    lectureId: 2, datasetVersionId: 8, question: 'What is the capital of France?',
    category: 'unsupported', answerable: false, expectedChunkIds: [],
  });
  assert.equal(c.answerable, false);
  assert.deepEqual(c.expectedChunkIds, []);
  assert.equal(c.reviewStatus, 'DRAFT');
  assert.equal(c.generationMethod, 'MANUAL');
  assert.match(c.caseKey, /^L2-V8-[A-Za-z0-9._-]+$/);
});

test('rejects an unsupported case that carries evidence', async () => {
  assert.equal(await status(golden.createGoldenCase('admin-1', {
    lectureId: 2, datasetVersionId: 8, question: 'Unsupported with evidence?',
    category: 'unsupported', answerable: false, expectedChunkIds: [101],
  })), 400);
});

test('rejects a version that does not belong to the lecture', async () => {
  assert.equal(await status(golden.createGoldenCase('admin-1', {
    lectureId: 2, datasetVersionId: 16, question: 'Wrong lecture/version pair?',
    category: 'factual', answerable: true, expectedChunkIds: [201],
  })), 404);
});

test('rejects evidence chunk IDs outside the pinned version', async () => {
  assert.equal(await status(golden.createGoldenCase('admin-1', {
    lectureId: 2, datasetVersionId: 8, question: 'Evidence from another version?',
    category: 'factual', answerable: true, expectedChunkIds: [101, 201],
  })), 400);
});

test('rejects a duplicate manual question in the same version (409)', async () => {
  const input = { lectureId: 2, datasetVersionId: 8, question: 'Explain few-shot prompting.',
    category: 'conceptual', answerable: true, expectedChunkIds: [102] };
  assert.equal(await status(golden.createGoldenCase('admin-1', input)), 'ok');
  assert.equal(await status(golden.createGoldenCase('admin-1', { ...input, question: '  explain   few-shot prompting. ' })), 409);
});

test('rejects an invalid category', async () => {
  assert.equal(await status(golden.createGoldenCase('admin-1', {
    lectureId: 2, datasetVersionId: 8, question: 'Some valid question?',
    category: 'trivia', answerable: true, expectedChunkIds: [101],
  })), 400);
});

// ── Review: evidence must come from the case's pinned version ──
test('review rejects expected chunk IDs outside the case version', async () => {
  assert.equal(await status(golden.reviewGoldenCase('admin-1', 1, { status: 'APPROVED', expectedChunkIds: [999] })), 400);
  assert.deepEqual(cases.get(1)!.expected_chunk_ids, [101], 'case must be unchanged after a rejected review');
});

test('review accepts in-version evidence and approves', async () => {
  const c = await golden.reviewGoldenCase('admin-1', 1, { status: 'APPROVED', expectedChunkIds: [101, 102] });
  assert.equal(c.reviewStatus, 'APPROVED');
  assert.deepEqual(c.expectedChunkIds, [101, 102]);
});

// ── Dashboard import must accept a realistic captured predictions.json ──
function benchmarkPair(n: number, answerChars: number) {
  const goldCases = Array.from({ length: n }, (_, i) => ({
    id: `L2-V8-c${i}`, lectureId: 2, datasetVersionId: 8, question: `Question number ${i}?`,
    category: i === 0 ? 'unsupported' : 'factual', answerable: i !== 0,
    expectedChunkIds: i === 0 ? [] : [1000 + i], reviewed: true, reviewedBy: 'faculty',
  }));
  const ids = (k: number) => Array.from({ length: k }, (_, j) => 1000 + j * 3);
  const predCases = goldCases.map(c => ({
    id: c.id, lectureId: 2, datasetVersionId: 8, vectorIds: ids(15), hybridIds: ids(25),
    dedupSelectionIds: ids(10), rerankedIds: ids(25), finalContextIds: ids(5), citationChunkIds: ids(5),
    refused: false, latencyMs: 1200, answer: 'x'.repeat(answerChars),
    human: { answerCorrect: 'UNREVIEWED', grounded: 'UNREVIEWED', citationValid: 'UNREVIEWED' },
  }));
  return {
    gold: JSON.stringify({ schemaVersion: 1, cases: goldCases }, null, 2),
    pred: JSON.stringify({ schemaVersion: 1, meta: {}, cases: predCases }, null, 2),
  };
}

test('import accepts a ~900k-char pretty predictions.json (317 cases with --answer)', async () => {
  const { gold, pred } = benchmarkPair(317, 1200);
  assert.ok(pred.length > 400000, `fixture should exceed the old limit (was ${pred.length})`);
  const run = await bench.importRagBenchmark('admin-1', 'Lecture 2 · capture', gold, pred);
  assert.equal(run.caseCount, 317);
  assert.equal(run.unsupported, 1);
});

test('import still rejects absurdly large JSON', async () => {
  assert.equal(await status(bench.importRagBenchmark('admin-1', 'Too big', 'x'.repeat(3_000_001), '{}')), 400);
});

const live = require('../services/evaluation/rag-benchmark-live.service') as typeof import('../services/evaluation/rag-benchmark-live.service');
const capture = require('../services/evaluation/rag-benchmark-capture.service') as typeof import('../services/evaluation/rag-benchmark-capture.service');
const startLiveRun = (fingerprint: string, onProgress = (_completed: number, _total: number) => {}) =>
  live.runGoldenBenchmark('admin-1', 2, 8, fingerprint, new AbortController().signal, onProgress);

function datasetForLiveEvaluation() {
  for (let i = 0; i < 10; i++) {
    const id = nextId++;
    cases.set(id, baseRow({
      id, case_key: `L2-V8-test-${id}`, lecture_id: 2, dataset_version_id: 8,
      question: `Approved question number ${i}?`, expected_chunk_ids: i ? [101] : [],
      category: i ? 'factual' : 'unsupported', answerable: i > 0, review_status: 'APPROVED',
    }));
  }
}

test('empty versions cannot run and a version from another lecture is rejected', async () => {
  assert.equal(await status(live.prepareGoldenBenchmark(2, 16)), 404);
  const prepared = await live.prepareGoldenBenchmark(4, 16);
  assert.equal(prepared.caseCount, 0);
  assert.match(prepared.evaluationIssue ?? '', /Approve at least one/);
  const result = live.runGoldenBenchmark('admin-1', 4, 16, prepared.fingerprint, new AbortController().signal, () => {});
  assert.equal(await status(result), 400);
});

test('a direct evaluation scores the selected approved cases without a gold file or unsupported cases', async () => {
  const id = nextId++;
  cases.set(id, baseRow({
    id, case_key: 'L4-V16-approved', lecture_id: 4, dataset_version_id: 16,
    question: 'Can this approved question be evaluated?', expected_chunk_ids: [201],
    category: 'factual', answerable: true, review_status: 'APPROVED',
  }));
  const draftId = nextId++;
  cases.set(draftId, baseRow({
    id: draftId, case_key: 'L4-V16-draft', lecture_id: 4, dataset_version_id: 16,
    question: 'Is this question still a draft?', expected_chunk_ids: [201],
    category: 'factual', answerable: true, review_status: 'DRAFT',
  }));
  const original = capture.captureRagCase;
  capture.captureRagCase = async c => {
    assert.deepEqual([c.id, c.lectureId, c.datasetVersionId], ['L4-V16-approved', 4, 16]);
    return {
      id: c.id, lectureId: c.lectureId, datasetVersionId: c.datasetVersionId,
      vectorIds: [201], hybridIds: [201], dedupSelectionIds: [201],
      rerankedIds: [201], finalContextIds: [201], citationChunkIds: [],
      refused: false, latencyMs: 20,
      human: { answerCorrect: 'UNREVIEWED', grounded: 'UNREVIEWED', citationValid: 'UNREVIEWED' },
    };
  };
  try {
    const scopes = await live.listApprovedGoldenBenchmarks();
    const selected = scopes.find(s => s.datasetVersionId === 16);
    assert.deepEqual([selected?.lectureId, selected?.caseCount, selected?.unsupported, selected?.evaluationIssue], [4, 1, 0, null]);
    const run = () => live.runGoldenBenchmark('admin-1', 4, 16, undefined, new AbortController().signal, () => {});
    const result = await run();
    assert.deepEqual(result.lectureVersions, ['4:16']);
    assert.equal(result.caseCount, 1);
    assert.equal(JSON.parse(result.metrics).refusal.unsupportedCorrectRate, null);

    versionStatuses.set(16, 'ARCHIVED');
    const archived = (await live.listApprovedGoldenBenchmarks()).find(s => s.datasetVersionId === 16);
    assert.equal(archived?.caseCount, 1);
    assert.match(archived?.evaluationIssue ?? '', /retained/);
    await assert.rejects(run(), /retained/);
  } finally {
    capture.captureRagCase = original;
    versionStatuses.set(16, 'ACTIVE');
    cases.delete(id);
    cases.delete(draftId);
  }
});

test('live run scores the exported snapshot on its pinned version and saves measured metrics', async () => {
  datasetForLiveEvaluation();
  const original = capture.captureRagCase;
  capture.captureRagCase = async c => {
    assert.deepEqual([c.lectureId, c.datasetVersionId], [2, 8]);
    return {
      id: c.id, lectureId: c.lectureId, datasetVersionId: c.datasetVersionId,
      vectorIds: [102, 101], hybridIds: [102, 101], dedupSelectionIds: c.answerable ? [101] : [],
      rerankedIds: [101, 102], finalContextIds: c.answerable ? [101] : [], citationChunkIds: [],
      refused: !c.answerable, latencyMs: 100,
      human: { answerCorrect: 'UNREVIEWED', grounded: 'UNREVIEWED', citationValid: 'UNREVIEWED' },
    };
  };
  try {
    const prepared = await live.prepareGoldenBenchmark(2, 8);
    assert.equal(prepared.evaluationIssue, null);
    assert.equal(prepared.fingerprint, createHash('sha256').update(prepared.goldJson).digest('hex'));
    assert.equal(JSON.parse(prepared.goldJson).cases.length, 11);
    const progress: number[] = [];
    const run = await startLiveRun(prepared.fingerprint, (n, total) => {
      assert.equal(total, 11);
      progress.push(n);
    });
    const metrics = JSON.parse(run.metrics);
    assert.deepEqual(progress, Array.from({ length: 12 }, (_, i) => i));
    assert.deepEqual(run.lectureVersions, ['2:8']);
    assert.equal(metrics.retrieval.vector.mrr, 0.55);
    assert.equal(metrics.retrieval.finalContext.recallAt5, 0.95);
    assert.equal(metrics.refusal.unsupportedCorrectRate, 1);
    assert.equal(metrics.citations.recall, null);
    assert.equal(metrics.human.answerCorrect.passRate, null);
  } finally {
    capture.captureRagCase = original;
  }
});

test('editing an approved case invalidates its earlier gold.json fingerprint', async () => {
  const prepared = await live.prepareGoldenBenchmark(2, 8);
  const before = calls.length;
  const approved = cases.get(1)!;
  cases.set(1, { ...approved, question: 'What is the role of prompt engineering?' });
  try {
    await assert.rejects(startLiveRun(prepared.fingerprint), /Generate a fresh gold.json/);
    assert.equal(calls.slice(before).some(c => c.sql.includes('INSERT INTO rag_benchmark_runs')), false);
  } finally {
    cases.set(1, approved);
  }
});

test('a retrieval failure never saves partial scores', async () => {
  const prepared = await live.prepareGoldenBenchmark(2, 8);
  const original = capture.captureRagCase;
  capture.captureRagCase = async c => ({
    id: c.id, lectureId: c.lectureId, datasetVersionId: c.datasetVersionId,
    vectorIds: [], hybridIds: [], dedupSelectionIds: [], rerankedIds: [], finalContextIds: [],
    citationChunkIds: [], refused: false, latencyMs: 100, captureError: 'simulated outage',
    human: { answerCorrect: 'UNREVIEWED', grounded: 'UNREVIEWED', citationValid: 'UNREVIEWED' },
  });
  const before = calls.length;
  try {
    assert.equal(await status(startLiveRun(prepared.fingerprint)), 503);
    assert.equal(calls.slice(before).some(c => c.sql.includes('INSERT INTO rag_benchmark_runs')), false);
  } finally {
    capture.captureRagCase = original;
  }
});

// ── Automatic drafting when a dataset version goes live ──
test('autoDraftGoldenCases drafts the activated lecture/version', async () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const dv = require('../services/datasets/dataset-version.service');
  assert.equal(typeof dv.autoDraftGoldenCases, 'function');
  const seen: number[][] = [];
  await dv.autoDraftGoldenCases(2, 17, async (l: number, v: number) => {
    seen.push([l, v]);
    return { datasetVersionId: v, lectureId: l, candidateChunks: 26, created: 26, skipped: 0 };
  });
  assert.deepEqual(seen, [[2, 17]]);
});

test('autoDraftGoldenCases never throws (activation must not fail because of it)', async () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const dv = require('../services/datasets/dataset-version.service');
  await dv.autoDraftGoldenCases(2, 17, async () => { throw new Error('relation "golden_benchmark_cases" does not exist'); });
  await dv.autoDraftGoldenCases(2, 17, () => { throw new Error('sync failure'); });
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log(`  ok  ${name}`); }
    catch (e) { console.error(`  FAIL ${name}\n       ${(e as Error).message}`); }
  }
  console.log(`\nGolden case checks: ${passed}/${tests.length} passed.`);
  process.exit(passed === tests.length ? 0 : 1);
})();
