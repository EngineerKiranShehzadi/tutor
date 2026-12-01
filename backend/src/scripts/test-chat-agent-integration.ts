/**
 * Mocked integration tests for lecture-agent integration in
 * chat.service.ts's askLectureAgent (Step 6).
 *
 * Nothing real is touched:
 *  - The shared pg pool's `query` is replaced with an in-memory fake that
 *    models just the tables askLectureAgent uses (lectures, chat_history,
 *    chat_sessions, student_questions, lecture_agent_profiles,
 *    rag_answer_memory incl. its UNIQUE key). It throws on any SQL shape it
 *    doesn't know, so an unexpected statement fails the test.
 *  - Every LLM/network dependency of the pipeline is injected through
 *    AskLectureAgentDeps (input/output guardrails, router, embedding,
 *    search, rerank, decomposition, answer generation, greeting).
 *  - The LLM provider is replaced with a tripwire that fails the run if
 *    anything reaches it.
 * The real lecture-agent-profile service and the real answer-memory service
 * run against the fake, so agent selection and cache-version propagation
 * are exercised for real.
 *
 * Usage: node_modules/.bin/ts-node --transpile-only src/scripts/test-chat-agent-integration.ts
 */
import * as fs from 'fs';
import * as path from 'path';
import pool from '../config/database';
import { env } from '../config/env';
import { AppError } from '../middleware/errorHandler';
import { LectureAgentProfile, QnaChunk } from '../types';
import {
  askLectureAgent,
  AskLectureAgentDeps,
  LECTURE_NOT_FOUND_MESSAGE,
} from '../services/chat/chat.service';
import { getEffectiveAnswerPromptVersion } from '../services/retrieval/rag-answer-memory.service';
import { LECTURE_SUMMARY_UNAVAILABLE_MESSAGE } from '../services/courses/lecture-summary.service';
import { EMBEDDING_MODEL_VERSION } from '../services/retrieval/embedding.service';
import { ANSWER_PROMPT_VERSION, generateAnswer } from '../services/chat/answer-generation.service';
import { buildTutoringModeInstruction } from '../services/tutoring/tutoring-mode.service';
import { CONCEPT_APPLICATION_CLARIFICATION, isConceptApplicationCandidate, standaloneExampleApplication } from '../services/tutoring/concept-application.service';
import { applySourceFramework } from '../services/tutoring/source-framework-application.service';
import { decomposeQuery } from '../rag/query-processing/decomposition/subquery-decomposition.service';
import { openAiLlmProvider } from '../llm/providers/openai-llm.provider';
import type { OutputGuardrailResult } from '../rag/guardrails/output/answer-verification.types';
import { runOutputGuardrail, type OutputGuardrailParams } from '../rag/guardrails/output/output-guardrail.service';
import type { FinishedTrace } from '../observability/types';
import { INSTRUCTIONS_BY_VIDEO_ID } from './seed-agent-profiles';

interface CaseResult { pass: boolean; detail?: string }
interface Case { label: string; run: () => Promise<CaseResult> }
const cases: Case[] = [];

// ── Fixtures ────────────────────────────────────────────────────────────

const STUDENT = '1e8039ae-e9b0-448f-b563-10351fab051c';
// A session is bound to one student AND one lecture (validated by askLectureAgent),
// so each lecture gets its own session id in the fake world.
const sessionOf = (lectureId: number): number => 1000 + lectureId;
const QUESTION = 'Who is the instructor of this course?';
const VERSION_ID = 7;
const EMB = [0.1, 0.2, 0.3];

const profileRow = (lectureId: number, name: string, videoId: string, isActive = true): LectureAgentProfile => ({
  lecture_id: lectureId, agent_name: name, instructions: INSTRUCTIONS_BY_VIDEO_ID[videoId], is_active: isActive,
  created_at: new Date('2026-10-11T00:00:00Z'), updated_at: new Date('2026-10-11T00:00:00Z'),
});

const lectureRow = (id: number, title: string, status = 'READY') => ({ id, title, status, youtube_video_id: null });

interface MemRow {
  id: number; student_id: string; lecture_id: number; normalized_query: string; dataset_version_id: number;
  embedding_model_version: string; answer_prompt_version: string; answer: string; source_chunk_ids: number[];
  cache_eligible: boolean; hit_count: number;
}
interface Stmt { kind: string; text: string; params: unknown[] }

interface World {
  lectures: ReturnType<typeof lectureRow>[];
  profiles: LectureAgentProfile[];
  storedSummaries: { lectureId: number; versionId: number; summary: string }[];
  memory: MemRow[];
  sessions: { id: number; student_id: string; lecture_id: number }[];
  history: { id: number; student_id: string; lecture_id: number; session_id: number; question: string; answer: string; source_chunk_ids: number[] }[];
  studentQuestions: { student_id: string; lecture_id: number; question: string }[];
  stmts: Stmt[];
  profileQueryError?: Error;
}

const newWorld = (over: Partial<World> = {}): World => ({
  lectures: [
    lectureRow(4, 'Introductory Lecture'),
    lectureRow(2, 'Lecture 2: Fundamentals of Crafting Simple, Fast, and Accurate Prompts'),
    lectureRow(9, 'Lecture without a profile'),
    lectureRow(8, 'Lecture with a disabled profile'),
    lectureRow(7, 'Lecture still processing', 'PROCESSING'),
  ],
  profiles: [
    profileRow(4, 'Nova', 'pCNit2x2gjY'),
    profileRow(2, 'Clarity', '1mi-gFalmSQ'),
    profileRow(8, 'Dormant', '0YM7Cfp8dIQ', false),
  ],
  memory: [], history: [], studentQuestions: [], stmts: [],
  storedSummaries: [{ lectureId: 4, versionId: VERSION_ID, summary: 'LECTURE SUMMARY TEXT' }],
  sessions: [4, 2, 9, 8, 7].map(l => ({ id: sessionOf(l), student_id: STUDENT, lecture_id: l })),
  ...over,
});

// Installs the fake over pool.query + a LLM tripwire for the duration of fn.
async function inWorld<T>(world: World, fn: () => Promise<T>): Promise<T> {
  const original = pool.query;
  const originalConnect = pool.connect;
  const tripwire = async () => { throw new Error('LLM provider reached — a pipeline dependency was not injected'); };
  const g = openAiLlmProvider.generate, gs = openAiLlmProvider.generateStream;
  openAiLlmProvider.generate = tripwire;
  openAiLlmProvider.generateStream = tripwire as never;
  let nextId = 5000;

  (pool as unknown as { query: unknown }).query = async (text: string, params: unknown[] = []) => {
    const t = text.replace(/\s+/g, ' ').trim();
    const rec = (kind: string) => world.stmts.push({ kind, text: t, params });
    const ok = (rows: unknown[] = [], rowCount = rows.length) => ({ rows, rowCount });

    // Dataset readiness (getLectureReadiness): these tests are about agent selection, so
    // every lecture the fake serves has a fully embedded active version. Not recorded as a
    // statement — it is the gate itself that is tested in test-dataset-pipeline.ts (17a-d).
    if (/\$1::int IS NULL OR l\.id = \$1/.test(t)) {
      return ok([{ id: params[0], active_version_id: 1, total: '1', missing_embedding: '0', wrong_model: '0' }]);
    }
    if (t === 'SELECT l.*, ap.agent_name FROM lectures l LEFT JOIN lecture_agent_profiles ap ON ap.lecture_id = l.id WHERE l.id = $1') {
      rec('lecture-load');
      return ok(world.lectures.filter(l => l.id === params[0]));
    }
    if (/FROM lecture_agent_profiles WHERE lecture_id = \$1/.test(t)) {
      rec('profile-load');
      if (world.profileQueryError) throw world.profileQueryError;
      return ok(world.profiles.filter(p => p.lecture_id === params[0]));
    }
    if (/^SELECT 1 AS ok FROM chat_sessions WHERE id = \$1 AND student_id = \$2 AND lecture_id = \$3$/.test(t)) {
      rec('session-validate');
      return ok(world.sessions.filter(x => x.id === params[0] && x.student_id === params[1] && x.lecture_id === params[2]).map(() => ({ ok: 1 })));
    }
    if (t.startsWith('SELECT anchor_question,next_stage FROM socratic_chat_state ')) {
      return ok();
    }
    if (/^INSERT INTO student_questions/.test(t)) {
      rec('student-question-insert');
      world.studentQuestions.push({ student_id: params[0] as string, lecture_id: params[1] as number, question: params[2] as string });
      return ok();
    }
    if (t.startsWith('SELECT question, answer FROM chat_history WHERE session_id = $1 AND student_id = $2')) {
      rec('history-load');
      const history = world.history.filter(h => h.session_id === params[0] && h.student_id === params[1]);
      return ok(history.reverse().slice(0, params[2] as number).map(({ question, answer }) => ({ question, answer })));
    }
    if (/^INSERT INTO chat_history/.test(t)) {
      rec('chat-history-insert');
      const [student_id, lecture_id, question, answer, source_chunk_ids, session_id] = params as [string, number, string, string, number[], number];
      const id = nextId++;
      world.history.push({ id, student_id, lecture_id, session_id, question, answer, source_chunk_ids });
      return ok([{ id }]);
    }
    if (/^UPDATE chat_sessions/.test(t)) { rec('session-touch'); return ok([], 1); }
    if (t.startsWith('SELECT v.lecture_summary AS summary FROM dataset_versions v')) {
      rec('summary-read');
      const row = world.storedSummaries.find(s => s.lectureId === params[0] && s.versionId === params[1]);
      return ok(row ? [{ summary: row.summary }] : []);
    }
    if (t.startsWith('UPDATE dataset_versions SET lecture_summary =')) {
      rec('summary-write');
      return ok([], 1);
    }
    if (/^SELECT pg_advisory_(?:lock|unlock)\(/.test(t)) return ok();

    // answer memory (real service)
    if (t.includes('SELECT active_version_id FROM lectures')) { rec('memory-active-version'); return ok([{ active_version_id: VERSION_ID }]); }
    if (t.includes('FROM dataset_version_chunks WHERE version_id = $1 AND chunk_id = ANY')) { rec('memory-version-guard'); return ok([{ n: String(new Set(params[1] as number[]).size) }]); }
    if (t.includes('FROM rag_answer_memory m') && t.includes('m.normalized_query = $3')) {
      rec('memory-exact-lookup');
      const [s, l, nq, h, em, v] = params as [string, number, string, number, string, string];
      const hit = world.memory.filter(r => r.student_id === s && r.lecture_id === l && r.normalized_query === nq
        && r.dataset_version_id === h && r.embedding_model_version === em && r.answer_prompt_version === v && r.cache_eligible);
      return ok(hit.slice(0, 1).map(r => ({ id: r.id, answer: r.answer, source_chunk_ids: r.source_chunk_ids })), hit.length);
    }
    if (t.includes('SELECT id FROM rag_answer_memory')) { rec('memory-stale-diagnostic'); return ok(); }
    if (t.includes('FROM lecture_qna_chunks') && t.includes('ANY($2)')) {
      rec('memory-fetch-chunks');
      return ok((params[1] as number[]).map(id => fakeChunk(id, params[0] as number)));
    }
    if (/^INSERT INTO rag_answer_memory/.test(t)) {
      rec('memory-upsert');
      const [s, l, , , , nq, , answer, chunkIds, h, em, v] = params as [string, number, number, string, string, string, string, string, number[], number, string, string];
      const existing = world.memory.find(r => r.student_id === s && r.lecture_id === l && r.normalized_query === nq
        && r.dataset_version_id === h && r.embedding_model_version === em && r.answer_prompt_version === v);
      if (existing) { existing.answer = answer; existing.source_chunk_ids = chunkIds; }
      else world.memory.push({ id: nextId++, student_id: s, lecture_id: l, normalized_query: nq, dataset_version_id: h,
        embedding_model_version: em, answer_prompt_version: v, answer, source_chunk_ids: chunkIds, cache_eligible: true, hit_count: 0 });
      return ok([], 1);
    }
    if (/^UPDATE rag_answer_memory SET hit_count/.test(t)) {
      rec('memory-hit-bump');
      const row = world.memory.find(r => r.id === params[0]);
      if (row) row.hit_count++;
      return ok([], 1);
    }
    rec('UNEXPECTED');
    throw new Error(`unexpected SQL: ${t.slice(0, 100)}`);
  };
  // Keep summary advisory locks on the same fake pool.
  Object.assign(pool, { connect: async () => ({ query: pool.query, release() {} }) });

  try {
    return await fn();
  } finally {
    (pool as unknown as { query: unknown }).query = original;
    Object.assign(pool, { connect: originalConnect });
    openAiLlmProvider.generate = g;
    openAiLlmProvider.generateStream = gs;
  }
}

const fakeChunk = (id: number, lectureId: number, text = `Q: q${id}\nA: a${id}`): QnaChunk => ({
  id, lecture_id: lectureId, topic: 't', question: `q${id}`, answer: `a${id}`, chunk_text: text,
  start_time: null, end_time: null, keywords: null,
});

const verifiedResult = (finalAnswer: string): OutputGuardrailResult => ({
  finalAnswer, verified: true, decision: 'VERIFIED', reason: 'VERIFIED', revisionAttempted: false, revisionSucceeded: false,
  verificationUnavailable: false, unsupportedClaimCount: 0, missingAspectCount: 0, expectedFormat: 'NATURAL_TEXT', formatValidationRequired: false,
  formatValid: true, formatRepairAttempted: false, formatRepairSucceeded: false, formatRepairRejected: null, piiDetected: false, piiCategories: [],
});
const fallbackResult = (finalAnswer: string): OutputGuardrailResult => ({
  ...verifiedResult(finalAnswer), verified: false, decision: 'INSUFFICIENT_EVIDENCE', reason: 'INSUFFICIENT_EVIDENCE',
});

interface Spies {
  order: string[];
  input: string[];
  route: string[];
  search: number[];
  generate: { args: unknown[] }[];
  output: OutputGuardrailParams[];
  greeting: unknown[][];
  summaryChunksFor: number[];
  profileLookups: number[];
  traces: FinishedTrace[];
}

function makeDeps(opts: {
  route?: 'FACT_QUESTION' | 'GREETING' | 'LECTURE_SUMMARY' | 'CONTEXTUAL_FOLLOW_UP';
  searchResult?: (lectureId: number) => QnaChunk[];
  inputAction?: 'ALLOW' | 'REJECT';
  outputVerified?: boolean;
  draft?: string;
  extra?: Partial<AskLectureAgentDeps>;
} = {}): { deps: AskLectureAgentDeps; spies: Spies } {
  const spies: Spies = { order: [], input: [], route: [], search: [], generate: [], output: [], greeting: [],
    summaryChunksFor: [], profileLookups: [], traces: [] };
  const draft = opts.draft ?? 'AGENT DRAFT ANSWER';
  const deps: AskLectureAgentDeps = {
    runInputGuardrails: async q => {
      spies.order.push('input-guardrail'); spies.input.push(q);
      return opts.inputAction === 'REJECT'
        ? { action: 'REJECT', reason: 'PROMPT_INJECTION' }
        : { action: 'ALLOW', sanitizedInput: q };
    },
    classifyRoute: async q => { spies.order.push('route'); spies.route.push(q); return { route: opts.route ?? 'FACT_QUESTION', source: 'rule' }; },
    generateEmbedding: async () => EMB,
    searchChunks: async (_e, lectureId) => { spies.order.push('search'); spies.search.push(lectureId);
      return (opts.searchResult ?? ((l: number) => [fakeChunk(1, l), fakeChunk(2, l)]))(lectureId); },
    rerankChunks: async (_q, c) => c.map(x => ({ ...x, rerankScore: 0.9 })),
    decomposeQuery: async q => ({ mode: 'DIRECT', effectiveQuery: q, subqueries: [], reason: 'NOT_COMPOUND', llmUsed: false }),
    generateAnswer: async (...args: unknown[]) => { spies.order.push('generate'); spies.generate.push({ args }); return draft; },
    runOutputGuardrail: async p => {
      spies.order.push('output-guardrail');
      spies.output.push(p);
      return opts.outputVerified === false ? fallbackResult(LECTURE_NOT_FOUND_MESSAGE) : verifiedResult(`VERIFIED: ${p.draftAnswer}`);
    },
    generateGreeting: async (...args: unknown[]) => { spies.order.push('greeting'); spies.greeting.push(args); return 'Hello from the tutor'; },
    getAllLectureChunks: async lectureId => { spies.summaryChunksFor.push(lectureId); return [fakeChunk(1, lectureId), fakeChunk(2, lectureId)]; },
    onTraceComplete: t => { spies.traces.push(t); },
    ...(opts.extra ?? {}),
  };
  return { deps, spies };
}

const ask = (lectureId: number, deps: AskLectureAgentDeps, question = QUESTION) =>
  askLectureAgent({ studentId: STUDENT, lectureId, question, sessionId: sessionOf(lectureId) }, deps);

const rejects = async (p: Promise<unknown>): Promise<unknown> => { try { await p; return null; } catch (e) { return e; } };
const kinds = (w: World) => w.stmts.map(s => s.kind);
const profileArg = (s: Spies, i = 0) => s.generate[i].args[7] as LectureAgentProfile | null | undefined;

// ── A–C: selection ──────────────────────────────────────────────────────

cases.push({
  label: 'A. Nova is selected for lecture_id 4 and reaches generateAnswer',
  run: async () => {
    const w = newWorld(); const { deps, spies } = makeDeps();
    await inWorld(w, () => ask(4, deps));
    const p = profileArg(spies);
    return { pass: spies.generate.length === 1 && p?.agent_name === 'Nova' && p.lecture_id === 4 && p.instructions === INSTRUCTIONS_BY_VIDEO_ID['pCNit2x2gjY'],
      detail: `agent=${p?.agent_name}, lecture=${p?.lecture_id}` };
  },
});

cases.push({
  label: 'B. Clarity is selected for lecture_id 2 (READY lecture simulated by the fake)',
  run: async () => {
    const w = newWorld(); const { deps, spies } = makeDeps();
    await inWorld(w, () => ask(2, deps));
    const p = profileArg(spies);
    return { pass: p?.agent_name === 'Clarity' && p.lecture_id === 2 && p.instructions === INSTRUCTIONS_BY_VIDEO_ID['1mi-gFalmSQ'],
      detail: `agent=${p?.agent_name}` };
  },
});

cases.push({
  label: 'C. Different lectures receive different agents; configurations never mix',
  run: async () => {
    const w = newWorld();
    const a = makeDeps(); const b = makeDeps();
    await inWorld(w, async () => { await ask(4, a.deps); await ask(2, b.deps); });
    const pa = profileArg(a.spies)!, pb = profileArg(b.spies)!;
    const pass = pa.agent_name !== pb.agent_name && pa.instructions !== pb.instructions
      && pa.lecture_id === 4 && pb.lecture_id === 2
      && !pb.instructions.includes('Introductory Lecture') && a.spies.search.every(l => l === 4) && b.spies.search.every(l => l === 2);
    return { pass, detail: `${pa.agent_name}@4, ${pb.agent_name}@2` };
  },
});

// ── D–F: explicit errors, no generic fallback ───────────────────────────

const noSideEffects = (w: World, s: Spies): boolean =>
  s.input.length === 0 && s.route.length === 0 && s.search.length === 0 && s.generate.length === 0 && s.output.length === 0
  && s.greeting.length === 0 && s.summaryChunksFor.length === 0
  && w.studentQuestions.length === 0 && w.history.length === 0 && w.memory.length === 0
  && !kinds(w).some(k => ['student-question-insert', 'chat-history-insert', 'session-touch', 'memory-upsert', 'memory-exact-lookup', 'history-load'].includes(k));

cases.push({
  label: 'D. Missing agent profile: explicit application error (503), nothing else executes or is written',
  run: async () => {
    const w = newWorld(); const { deps, spies } = makeDeps();
    const err = await inWorld(w, () => rejects(ask(9, deps)));
    const trace = spies.traces[0] as unknown as { status?: string; attributes?: Record<string, unknown> };
    const pass = err instanceof AppError && err.statusCode === 503 && /not been configured/.test(err.message)
      && noSideEffects(w, spies) && spies.traces.length === 1 && trace.status === 'ERROR';
    return { pass, detail: err instanceof Error ? `${(err as AppError).statusCode}: ${err.message}` : 'no error' };
  },
});

cases.push({
  label: 'E. Inactive agent profile: explicit application error (503), nothing else executes or is written',
  run: async () => {
    const w = newWorld(); const { deps, spies } = makeDeps();
    const err = await inWorld(w, () => rejects(ask(8, deps)));
    const pass = err instanceof AppError && err.statusCode === 503 && /currently unavailable/.test(err.message)
      && noSideEffects(w, spies) && spies.traces.length === 1;
    return { pass, detail: err instanceof Error ? `${(err as AppError).statusCode}: ${err.message}` : 'no error' };
  },
});

cases.push({
  label: 'F. Database failure while loading the profile is never NOT_FOUND and never a generic-tutor answer',
  run: async () => {
    const dbErr = Object.assign(new Error('connection terminated unexpectedly'), { code: '57P01' });
    const w = newWorld({ profileQueryError: dbErr }); const { deps, spies } = makeDeps();
    let value: unknown = 'resolved';
    let thrown: unknown = null;
    await inWorld(w, async () => { try { value = await ask(4, deps); } catch (e) { thrown = e; } });
    const pass = value === 'resolved' && thrown === dbErr && !(thrown instanceof AppError)
      && (thrown as { code?: string }).code === '57P01' && noSideEffects(w, spies) && spies.traces.length === 1;
    return { pass, detail: thrown ? `threw original error (same instance=${thrown === dbErr}, AppError=${thrown instanceof AppError})` : `resolved: ${JSON.stringify(value)}` };
  },
});

// ── G–H: cache version ──────────────────────────────────────────────────

cases.push({
  label: 'G. One effective version is used for memory lookup and write, and it is the agent version (not the generic version)',
  run: async () => {
    const w = newWorld(); const { deps } = makeDeps();
    await inWorld(w, () => ask(4, deps));
    const lookup = w.stmts.find(s => s.kind === 'memory-exact-lookup')!;
    const upsert = w.stmts.find(s => s.kind === 'memory-upsert')!;
    const expected = getEffectiveAnswerPromptVersion(w.profiles.find(p => p.lecture_id === 4)!);
    const pass = lookup.params[5] === expected && upsert.params[11] === expected && expected !== ANSWER_PROMPT_VERSION && expected.startsWith(`${ANSWER_PROMPT_VERSION}+agent:`)
      && w.memory.length === 1 && w.memory[0].answer_prompt_version === expected;
    return { pass, detail: `lookup=${String(lookup.params[5]).slice(0, 14)}… write=${String(upsert.params[11]).slice(0, 14)}…` };
  },
});

cases.push({
  label: 'H. An old generic ("v1") cached answer is not returned to an agent request; it stays untouched; the agent answer is then cached and reused',
  run: async () => {
    const generic: MemRow = { id: 79, student_id: STUDENT, lecture_id: 4, normalized_query: 'who is the instructor of this course',
      dataset_version_id: VERSION_ID, embedding_model_version: EMBEDDING_MODEL_VERSION, answer_prompt_version: 'v1',
      answer: 'GENERIC CACHED ANSWER', source_chunk_ids: [1], cache_eligible: true, hit_count: 0 };
    const snapshot = JSON.stringify(generic);
    const w = newWorld({ memory: [generic] });
    const first = makeDeps(); const second = makeDeps();
    const r1 = await inWorld(w, () => ask(4, first.deps));
    const genericAfterFirst = JSON.stringify(w.memory.find(r => r.id === 79));
    const r2 = await inWorld(w, () => ask(4, second.deps));
    const pass = r1.answer !== 'GENERIC CACHED ANSWER' && first.spies.generate.length === 1          // went through generation
      && genericAfterFirst === snapshot && JSON.stringify(w.memory.find(r => r.id === 79)) === snapshot  // legacy row never modified
      && w.memory.length === 2
      && r2.answer === r1.answer && second.spies.generate.length === 0                                  // second ask = agent-version cache hit
      && r2.answer !== 'GENERIC CACHED ANSWER';
    return { pass, detail: `first="${r1.answer}", secondServedFromCache=${second.spies.generate.length === 0}, rows=${w.memory.length}` };
  },
});

// ── I–K: pipeline preserved ─────────────────────────────────────────────

cases.push({
  label: 'I. The exact profile object returned by the selection step is what reaches generateAnswer (and the lecture title is unchanged)',
  run: async () => {
    const w = newWorld();
    const novaObject = profileRow(4, 'Nova', 'pCNit2x2gjY');
    const seam: string[] = [];
    const { deps, spies } = makeDeps({ extra: { getAgentProfile: async id => { seam.push(`lookup:${id}`); return { status: 'FOUND', profile: novaObject }; } } });
    await inWorld(w, () => ask(4, deps));
    const a = spies.generate[0].args;
    const pass = a[7] === novaObject && a[2] === 'Introductory Lecture' && a[0] === QUESTION
      && seam.join() === 'lookup:4' && JSON.stringify(a[8]) === '[]';
    return { pass, detail: `seam=${seam.join()}, argCount=${a.length}` };
  },
});

cases.push({
  label: 'J. Retrieval and summary stay lecture-scoped to the requested lecture_id',
  run: async () => {
    const w = newWorld();
    const fact = makeDeps(); const summary = makeDeps({ route: 'LECTURE_SUMMARY' });
    await inWorld(w, async () => { await ask(2, fact.deps); await ask(4, summary.deps, 'Summarize this lecture.'); });
    const lookups = w.stmts.filter(s => s.kind === 'memory-exact-lookup').map(s => s.params[1]);
    const pass = fact.spies.search.length === 1 && fact.spies.search[0] === 2
      && summary.spies.summaryChunksFor.join() === '4' && summary.spies.search.length === 0
      && lookups.every(l => l === 2);
    return { pass, detail: `search=[${fact.spies.search}] summary=[${summary.spies.summaryChunksFor}] memoryLookupLecture=[${lookups}]` };
  },
});

cases.push({
  label: 'J2. Both routes return the saved summary for the active version and keep its lecture sources',
  run: async () => {
    const production = await import('../rag/agentic-graph/production-deps');
    const original = production.buildProductionDeps;
    const graphEnabled = env.AGENTIC_GRAPH_ENABLED;
    const summary = '## Lecture overview\n\nThe lecture introduces two prompting techniques.';
    const question = 'Summarize this lecture.';
    try {
      const buildDeps: typeof original = context => ({
        ...original(context),
        assessClarity: async () => { throw new Error('Whole-lecture summary reached the graph clarity assessor'); },
      });
      Object.assign(production, { buildProductionDeps: buildDeps });
      for (const enabled of [false, true]) {
        Object.assign(env, { AGENTIC_GRAPH_ENABLED: enabled });
        const w = newWorld({ storedSummaries: [
          { lectureId: 4, versionId: VERSION_ID - 1, summary: 'Summary of previous version' },
          { lectureId: 4, versionId: VERSION_ID, summary },
        ] });
        const { deps, spies } = makeDeps({ extra: { classifyRoute: undefined } });
        const result = await inWorld(w, () => ask(4, deps, question));
        const reads = w.stmts.filter(s => s.kind === 'summary-read');
        if (result.answer !== summary || w.history[0]?.answer !== summary || result.sources.map(c => c.id).join() !== '1,2'
          || reads.length !== 1 || reads[0].params[0] !== 4 || reads[0].params[1] !== VERSION_ID
          || spies.search.length !== 0 || kinds(w).includes('summary-write')
          || spies.traces[0]?.attributes.responseStatus !== 'SUMMARY_ANSWERED') {
          return { pass: false, detail: `Stored summary path failed with agentic graph ${enabled ? 'enabled' : 'disabled'}` };
        }
      }
      return { pass: true };
    } finally {
      Object.assign(production, { buildProductionDeps: original });
      Object.assign(env, { AGENTIC_GRAPH_ENABLED: graphEnabled });
    }
  },
});

cases.push({
  label: 'J3. A missing active-version summary returns 503 without loading sources or saving a reply',
  run: async () => {
    const graphEnabled = env.AGENTIC_GRAPH_ENABLED;
    try {
      for (const enabled of [false, true]) {
        Object.assign(env, { AGENTIC_GRAPH_ENABLED: enabled });
        const w = newWorld({ storedSummaries: [
          { lectureId: 4, versionId: VERSION_ID - 1, summary: 'Summary of previous version' },
        ] });
        const { deps, spies } = makeDeps({ extra: { classifyRoute: undefined } });
        const err = await inWorld(w, () => rejects(ask(4, deps, 'Summarize this lecture.')));
        const pass = err instanceof AppError && err.statusCode === 503
          && err.message === LECTURE_SUMMARY_UNAVAILABLE_MESSAGE
          && w.history.length === 0 && spies.summaryChunksFor.length === 0 && spies.search.length === 0
          && !kinds(w).includes('summary-write')
          && spies.traces[0]?.attributes.failedStage === 'read-stored-summary';
        if (!pass) return { pass, detail: `Agentic graph enabled=${enabled}` };
      }
      return { pass: true };
    } finally {
      Object.assign(env, { AGENTIC_GRAPH_ENABLED: graphEnabled });
    }
  },
});

cases.push({
  label: 'K. Guardrails stay active and in order: input guardrail first; output guardrail judges the real draft against the real evidence; its result is what is saved',
  run: async () => {
    const w = newWorld(); const { deps, spies } = makeDeps({ draft: 'DRAFT-XYZ' });
    const res = await inWorld(w, () => ask(4, deps));
    const saved = w.history[0];
    const orderOk = spies.order.join('>') === 'input-guardrail>route>search>generate>output-guardrail';
    const pass = orderOk && spies.output.length === 1 && spies.output[0].draftAnswer === 'DRAFT-XYZ'
      && spies.output[0].evidenceTexts.length === 2 && spies.output[0].evidenceTexts.every(t => t.startsWith('Q: q'))
      && res.answer === 'VERIFIED: DRAFT-XYZ' && saved.answer === 'VERIFIED: DRAFT-XYZ';
    return { pass, detail: spies.order.join('>') };
  },
});

cases.push({
  label: 'K2. Unverified output (conservative fallback) is persisted but never cached; input-guardrail REJECT still blocks before any retrieval',
  run: async () => {
    const w1 = newWorld(); const unverified = makeDeps({ outputVerified: false });
    const r1 = await inWorld(w1, () => ask(4, unverified.deps));
    const w2 = newWorld(); const rejected = makeDeps({ inputAction: 'REJECT' });
    const e2 = await inWorld(w2, () => rejects(ask(4, rejected.deps)));
    const pass = r1.answer === LECTURE_NOT_FOUND_MESSAGE && w1.memory.length === 0 && !kinds(w1).includes('memory-upsert')
      && w1.history[0]?.answer === LECTURE_NOT_FOUND_MESSAGE
      && e2 instanceof AppError && e2.statusCode === 400
      && rejected.spies.search.length === 0 && rejected.spies.generate.length === 0 && w2.history.length === 0 && w2.studentQuestions.length === 0;
    return { pass };
  },
});

// ── L–N: unchanged paths and validation ordering ────────────────────────

cases.push({
  label: 'L. Greeting and summary behave as before (no profile passed to them) while profile validation is enforced first',
  run: async () => {
    const w = newWorld();
    const g = makeDeps({ route: 'GREETING' }); const s = makeDeps({ route: 'LECTURE_SUMMARY' });
    const rg = await inWorld(w, () => ask(4, g.deps, 'hello'));
    const rs = await inWorld(w, () => ask(4, s.deps, 'Summarize this lecture.'));
    const greetingOk = rg.answer === 'Hello from the tutor' && rg.sources.length === 0 && g.spies.greeting.length === 1
      && g.spies.greeting[0][1] === 'Introductory Lecture' && g.spies.search.length === 0 && g.spies.generate.length === 0;
    const summaryOk = rs.answer === 'LECTURE SUMMARY TEXT' && rs.sources.length === 2 && kinds(w).includes('summary-read')
      && s.spies.search.length === 0 && s.spies.generate.length === 0;

    // A lecture without a profile is rejected before either route runs.
    const wBad = newWorld();
    const gb = makeDeps({ route: 'GREETING' }); const sb = makeDeps({ route: 'LECTURE_SUMMARY' });
    const eg = await inWorld(wBad, () => rejects(ask(9, gb.deps, 'hello')));
    const es = await inWorld(wBad, () => rejects(ask(9, sb.deps, 'Summarize this lecture.')));
    const enforced = eg instanceof AppError && es instanceof AppError
      && gb.spies.greeting.length === 0 && !kinds(wBad).includes('summary-read') && sb.spies.summaryChunksFor.length === 0
      && wBad.history.length === 0;
    return { pass: greetingOk && summaryOk && enforced, detail: `greeting=${greetingOk}, summary=${summaryOk}, enforcedWithoutProfile=${enforced}` };
  },
});

cases.push({
  label: 'M. A non-READY lecture still fails the existing READY check first (400) — the agent profile is never even looked up',
  run: async () => {
    const w = newWorld(); const { deps, spies } = makeDeps({ extra: {} });
    const err = await inWorld(w, () => rejects(ask(7, deps)));
    const pass = err instanceof AppError && err.statusCode === 400 && /not ready/.test(err.message)
      && !kinds(w).includes('profile-load') && noSideEffects(w, spies);
    return { pass, detail: err instanceof Error ? `${(err as AppError).statusCode}: ${err.message}` : 'no error' };
  },
});

cases.push({
  label: 'N. Chat persistence is intact: question logged, history row (student, lecture, question, answer, source ids, session) saved, session touched',
  run: async () => {
    const w = newWorld(); const { deps } = makeDeps();
    const res = await inWorld(w, () => ask(4, deps));
    const h = w.history[0];
    const notFound = makeDeps({ searchResult: () => [] });
    const wNf = newWorld();
    const rNf = await inWorld(wNf, () => ask(4, notFound.deps));
    const pass = w.studentQuestions.length === 1 && w.studentQuestions[0].lecture_id === 4 && w.studentQuestions[0].question === QUESTION
      && w.history.length === 1 && h.student_id === STUDENT && h.lecture_id === 4 && h.session_id === sessionOf(4)
      && h.question === QUESTION && h.answer === res.answer && JSON.stringify(h.source_chunk_ids) === JSON.stringify([1, 2])
      && kinds(w).includes('session-touch') && res.sources.length === 2
      // not-found path unchanged: exact message, no sources, still persisted
      && rNf.answer === LECTURE_NOT_FOUND_MESSAGE && rNf.sources.length === 0
      && wNf.history[0].answer === LECTURE_NOT_FOUND_MESSAGE && wNf.history[0].source_chunk_ids.length === 0
      && notFound.spies.generate.length === 0;
    return { pass };
  },
});

// ── Extra safety / scope checks ─────────────────────────────────────────

cases.push({
  label: 'O. A profile belonging to another lecture is rejected (defence in depth) and never reaches generation',
  run: async () => {
    const w = newWorld();
    const wrong = profileRow(2, 'Clarity', '1mi-gFalmSQ');
    const { deps, spies } = makeDeps({ extra: { getAgentProfile: async () => ({ status: 'FOUND', profile: wrong }) } });
    const err = await inWorld(w, () => rejects(ask(4, deps)));
    return { pass: err instanceof Error && /returned for lecture #4/.test(err.message) && spies.generate.length === 0 && w.history.length === 0, detail: (err as Error)?.message };
  },
});

cases.push({
  label: 'P. Legacy 7-parameter generateAnswer stubs still work (extra profile argument is simply ignored)',
  run: async () => {
    const w = newWorld(); const { deps } = makeDeps();
    // Only the pre-agent 7 parameters are declared; the 8th is ignored.
    const legacy = async (q: string, _c: QnaChunk[], _t: string, _h?: unknown[], _u?: string[], _a?: number, _s?: unknown) => `legacy:${q}`;
    const res = await inWorld(w, () => ask(4, { ...deps, generateAnswer: legacy }));
    return { pass: res.answer === `VERIFIED: legacy:${QUESTION}`, detail: `answer="${res.answer}"` };
  },
});

cases.push({
  label: 'Q. Source check: profile is selected by lectureId only via the profile service seam; no title/number/LLM-based selection',
  run: async () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'chat', 'chat.service.ts'), 'utf8');
    const code = src.replace(/\/\/.*$/gm, '');
    const calls = [...code.matchAll(/getAgentProfile\(([^)]*)\)/g)].map(m => m[1].trim());
    const readyIdx = code.indexOf("lecture.status !== 'READY'");
    const profileIdx = code.indexOf('getAgentProfile(lectureId)');
    const inputIdx = code.indexOf("currentStage = 'input-guardrail'");
    const pass = calls.length === 1 && calls[0] === 'lectureId'
      && readyIdx > 0 && profileIdx > readyIdx && inputIdx > profileIdx
      && !/getAgentProfile\([^)]*(title|youtube|num|agentName)/i.test(code)
      && (code.match(/getEffectiveAnswerPromptVersion\(/g) ?? []).length === 1;
    return { pass, detail: `calls=[${calls}] order ready<profile<input=${readyIdx < profileIdx && profileIdx < inputIdx}` };
  },
});

// ── D3: one retrieval outage, one outcome on both paths ─────────────────

const decomposed = (q: string) => ({ mode: 'DECOMPOSED' as const, effectiveQuery: q, subqueries: ['part one?', 'part two?'], reason: 'DECOMPOSED' as never, llmUsed: true });
const rerankDown = async (): Promise<QnaChunk[]> => { throw new Error('rerank server down'); };
const outcomeOf = async (extra: Partial<AskLectureAgentDeps>, opts: { searchResult?: (l: number) => QnaChunk[] } = {}) => {
  const w = newWorld(); const { deps, spies } = makeDeps({ ...opts, extra });
  let answer: string | null = null;
  const err = await inWorld(w, () => rejects(ask(4, deps).then(r => { answer = r.answer; })));
  const t = spies.traces[0];
  return { err, answer: answer as string | null, w, spies, status: t?.status, attrs: (t?.attributes ?? {}) as Record<string, unknown> };
};

cases.push({
  label: 'D3a. Rerank outage gives the same result on DIRECT and DECOMPOSED: an error (not "not found"), RERANKER_FAILURE, nothing saved',
  run: async () => {
    const direct = await outcomeOf({ rerankChunks: rerankDown });
    const dec = await outcomeOf({ rerankChunks: rerankDown, decomposeQuery: async q => decomposed(q) });
    const same = (o: typeof direct) => o.err instanceof Error && !(o.err instanceof AppError) && o.answer === null
      && o.status === 'ERROR' && o.attrs.responseStatus === 'ERROR' && o.attrs.notFoundReason === 'RERANKER_FAILURE'
      && !kinds(o.w).includes('chat-history-insert') && o.spies.generate.length === 0;
    return { pass: same(direct) && same(dec) && dec.attrs.failedStage === 'decomposed-retrieval',
      detail: `direct=${String(direct.attrs.notFoundReason)}/${String(direct.attrs.failedStage)}, decomposed=${String(dec.attrs.notFoundReason)}/${String(dec.attrs.failedStage)}` };
  },
});

cases.push({
  label: 'D3b. Embedding outage on a DECOMPOSED query is an error with EMBEDDING_FAILURE',
  run: async () => {
    const dec = await outcomeOf({ generateEmbedding: async () => { throw new Error('embedder down'); }, decomposeQuery: async q => decomposed(q) });
    return { pass: dec.err instanceof Error && dec.attrs.notFoundReason === 'EMBEDDING_FAILURE' && !kinds(dec.w).includes('chat-history-insert'),
      detail: `reason=${String(dec.attrs.notFoundReason)}` };
  },
});

cases.push({
  label: 'D3c. A DECOMPOSED query with no evidence (all lookups ran) is still NOT_FOUND, with the observed reason',
  run: async () => {
    const dec = await outcomeOf({ decomposeQuery: async q => decomposed(q) }, { searchResult: () => [] });
    return { pass: dec.err === null && dec.answer === LECTURE_NOT_FOUND_MESSAGE && dec.attrs.responseStatus === 'NOT_FOUND'
      && dec.attrs.notFoundReason === 'NO_VECTOR_CANDIDATES',
      detail: `answer=${String(dec.answer).slice(0, 30)}, reason=${String(dec.attrs.notFoundReason)}` };
  },
});

// ── D4 / D6 / D9 ────────────────────────────────────────────────────────

cases.push({
  label: 'D4. Streamed draft pieces are PII-redacted before they are sent (no raw email/phone ever streamed)',
  run: async () => {
    const pieces = ['Write to jo', 'hn.doe@exam', 'ple.com or call 0300 12', '34567 today.'];
    const sent: string[] = [];
    const w = newWorld();
    const { deps } = makeDeps({ extra: {
      generateAnswer: async (...args: unknown[]) => {
        const stream = args[6] as { onDelta: (t: string) => void } | undefined;
        for (const p of pieces) stream?.onDelta(p);
        return pieces.join('');
      },
    } });
    await inWorld(w, () => askLectureAgent(
      { studentId: STUDENT, lectureId: 4, question: QUESTION, sessionId: sessionOf(4), stream: { onDelta: t => sent.push(t) } }, deps));
    const shown = sent.join('');
    const pass = shown === 'Write to [EMAIL] or call [PHONE] today.' && !/john|doe@|0300|1234567/.test(sent.join('|'));
    return { pass, detail: `shown="${shown}"` };
  },
});

cases.push({
  label: 'D6. A 2-subquery decomposed question gets 8 context chunks (single question: 5)',
  run: async () => {
    const many = (l: number) => Array.from({ length: 12 }, (_, i) => fakeChunk(i + 1, l));
    const dec = makeDeps({ searchResult: many, extra: { decomposeQuery: async q => decomposed(q) } });
    const dir = makeDeps({ searchResult: many });
    await inWorld(newWorld(), () => ask(4, dec.deps));
    await inWorld(newWorld(), () => ask(4, dir.deps));
    const n = (sp: Spies) => (sp.generate[0]?.args[1] as QnaChunk[] | undefined)?.length;
    return { pass: n(dec.spies) === 8 && n(dir.spies) === 5, detail: `decomposed=${n(dec.spies)}, direct=${n(dir.spies)}` };
  },
});

cases.push({
  label: 'D9/ST2. Only the masked question is stored, sent to the LLM, embedded and reranked (embedding and rerank are third parties); answer memory is skipped',
  run: async () => {
    const RAW = 'What does 203.45.67.89 mean here?';
    const MASKED = 'What does [IP_ADDRESS] mean here?';
    const embedded: string[] = []; const reranked: string[] = [];
    const w = newWorld();
    const { deps, spies } = makeDeps({ extra: {
      runInputGuardrails: async () => ({ action: 'SANITIZE', reason: 'PII_DETECTED', sanitizedInput: MASKED }),
      generateEmbedding: async t => { embedded.push(t); return EMB; },
      rerankChunks: async (q, c) => { reranked.push(q); return c.map(x => ({ ...x, rerankScore: 0.9 })); },
    } });
    await inWorld(w, () => ask(4, deps, RAW));
    // memory-active-version is the request's dataset-version pin, not a cache read.
    const memoryStmts = w.stmts.filter(s => s.kind.startsWith('memory-') && s.kind !== 'memory-active-version').map(s => s.kind);
    const stored = [w.studentQuestions[0]?.question, w.history[0]?.question];
    const trace = spies.traces[0] as unknown as { attributes?: Record<string, unknown> };
    const pass = stored.every(q => q === MASKED)
      && spies.generate[0]?.args[0] === MASKED
      && reranked.length === 1 && reranked[0] === MASKED
      // Only the search embeds; the masked text can't key a cached answer
      // (two different numbers mask to the same text), so memory is never read or written.
      && embedded.length === 1 && embedded[0] === MASKED
      && memoryStmts.length === 0 && trace.attributes?.memoryResult === 'NOT_ATTEMPTED';
    return { pass, detail: `embedded=[${embedded.map(t => (t === RAW ? 'RAW' : t === MASKED ? 'MASKED' : '?')).join(',')}], rerank=${reranked[0] === RAW ? 'RAW' : reranked[0] === MASKED ? 'MASKED' : 'other'}, stored=${stored.map(q => (q === MASKED ? 'M' : 'X')).join('')}, memory=[${memoryStmts.join(',')}], memoryResult=${trace.attributes?.memoryResult}` };
  },
});

cases.push({
  label: 'P4. One part\'s rerank fails, the other is answered: failed part goes to the generator as unavailable (not uncovered), answer saved, not cached',
  run: async () => {
    const w = newWorld();
    const { deps, spies } = makeDeps({ extra: {
      decomposeQuery: async q => decomposed(q),
      rerankChunks: async (q, c) => { if (q === 'part two?') throw new Error('rerank down'); return c.map(x => ({ ...x, rerankScore: 0.9 })); },
      runAdaptiveRetrieval: async p => ({ triggered: false, iterations: [], stopReason: 'NO_MISSING_ASPECT', selectedChunks: [],
        coveredSubqueryIndexes: p.coveredSubqueryIndexes, uncoveredSubqueryIndexes: p.uncoveredSubqueryIndexes }) as never,
    } });
    const r = await inWorld(w, () => ask(4, deps));
    const g = spies.generate[0]?.args;
    const pass = r.answer === 'VERIFIED: AGENT DRAFT ANSWER'
      && JSON.stringify(g?.[4]) === '[]' && JSON.stringify(g?.[8]) === '["part two?"]'
      && w.history.length === 1 && !kinds(w).includes('memory-upsert');
    return { pass, detail: `uncovered=${JSON.stringify(g?.[4])}, unavailable=${JSON.stringify(g?.[8])}, cached=${kinds(w).includes('memory-upsert')}` };
  },
});

cases.push({
  label: 'Agentic questions search both requested topics and distinguish missing evidence from a lookup failure',
  run: async () => {
    const question = 'tell me about publications and supervision of dr adeel?';
    const parts = ['What are Dr. Adeel’s publications?', 'What is Dr. Adeel’s supervision record?'];
    const production = await import('../rag/agentic-graph/production-deps');
    const buildDeps = production.buildProductionDeps;
    const graphEnabled = env.AGENTIC_GRAPH_ENABLED;
    const decompositionEnabled = env.QUERY_DECOMPOSITION.ENABLED;
    try {
      Object.assign(env, { AGENTIC_GRAPH_ENABLED: true });
      Object.assign(env.QUERY_DECOMPOSITION, { ENABLED: true });
      for (const coverage of ['BOTH', 'MISSING', 'UNAVAILABLE'] as const) {
        const followUp = coverage === 'MISSING';
        Object.assign(production, { buildProductionDeps: (context: Parameters<typeof buildDeps>[0]) => ({
          ...buildDeps(context),
          classifyRoute: async () => followUp ? 'CONTEXTUAL_FOLLOW_UP' : 'FACT_QUESTION',
          assessClarity: async () => ({ clear: true, clarification: '' }),
          transformQuery: async () => question,
          expandQuery: async () => { throw new Error('A confirmed multipart query must skip graph expansion'); },
        }) });
        const world = newWorld();
        const embedded: string[] = [];
        let plannerCalls = 0;
        const { deps, spies } = makeDeps({ extra: {
          decomposeQuery: q => decomposeQuery(q, { decompositionCaller: async effectiveQuery => {
            if (effectiveQuery !== question) throw new Error('The planner needs the resolved question');
            plannerCalls++;
            return { decision: 'DECOMPOSE', subqueries: parts, reason: 'separate topics' };
          } }),
          generateEmbedding: async q => { embedded.push(q); return [parts.indexOf(q)]; },
          searchChunks: async ([part], lectureId) => {
            if (part === 1 && coverage === 'UNAVAILABLE') throw new Error('Lookup failed');
            if (part === 1 && followUp) return [];
            return [fakeChunk(100 + part, lectureId, part === 0 ? 'Publications: 3 books.' : 'Supervision: 7 PhD graduates.')];
          },
          lookupAnswerMemory: async () => { throw new Error('Multipart questions cannot use answer memory'); },
          writeAnswerMemory: async () => { throw new Error('Multipart questions cannot write answer memory'); },
          runAdaptiveRetrieval: async p => ({
            triggered: false, iterations: [], stopReason: 'PLANNER_STOPPED', selectedChunks: [],
            coveredSubqueryIndexes: p.coveredSubqueryIndexes, uncoveredSubqueryIndexes: p.uncoveredSubqueryIndexes,
          }),
        } });
        const result = await inWorld(world, () => ask(4, deps, followUp ? 'And what about his publications and supervision?' : question));
        const output = spies.output[0];
        const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
        if (plannerCalls !== 1 || !same(embedded, parts) || !same(output?.requestedAspects, parts)
          || !same(result.sources.map(chunk => chunk.id).sort(), coverage === 'BOTH' ? [100, 101] : [100])
          || !same(output?.uncoveredAspects, followUp ? [parts[1]] : [])
          || !same(output?.unavailableAspects, coverage === 'UNAVAILABLE' ? [parts[1]] : [])
          || world.history.length !== 1 || spies.traces[0]?.attributes.decompositionMode !== 'DECOMPOSED') {
          return { pass: false, detail: `Coverage case ${coverage} did not complete through the multipart path` };
        }
      }
      return { pass: true };
    } finally {
      Object.assign(production, { buildProductionDeps: buildDeps });
      Object.assign(env, { AGENTIC_GRAPH_ENABLED: graphEnabled });
      Object.assign(env.QUERY_DECOMPOSITION, { ENABLED: decompositionEnabled });
    }
  },
});

cases.push({
  label: 'Agentic generation and revision use the selected style for every repeated question',
  run: async () => {
    const production = await import('../rag/agentic-graph/production-deps');
    const original = production.buildProductionDeps;
    const previousGraph = env.AGENTIC_GRAPH_ENABLED;
    const previousFlag = process.env.ADAPTIVE_TUTORING_MODES_ENABLED;
    const previousSocraticFlag = process.env.ADAPTIVE_TUTORING_SOCRATIC_ENABLED;
    const previousAnswerProvider = env.LLM.RAG_ANSWER.PROVIDER;
    const previousVerifierProvider = env.LLM.ANSWER_VERIFICATION.PROVIDER;
    const modes = ['SIMPLE', 'ACADEMIC', 'REAL_LIFE_EXAMPLE', 'EXAM_PREP'] as const;
    const evidence = 'The lecture reports 11% recall when listening and 89% when taking notes.';
    const chunks = [fakeChunk(101, 4, evidence)];
    const question = 'What is the effect of taking notes?';
    const world = newWorld();
    const { deps } = makeDeps();
    const observed: { mode: string; revision: boolean; evidence: boolean }[] = [];
    const answers: string[] = [];

    // Exercise the real graph, generator, and reviser with fixture evidence and a fake provider.
    const buildDeps: typeof original = (context) => {
      let checks = 0;
      return {
        ...original(context),
        classifyRoute: async () => 'FACT_QUESTION',
        assessClarity: async () => ({ clear: true, clarification: '' }),
        transformQuery: async text => text,
        expandQuery: async text => [text],
        retrieve: async () => chunks,
        gradeDocuments: async () => 'RELEVANT',
        verifyGrounded: async () => ({
          grounded: ++checks > 1,
          unsupportedClaims: checks === 1 ? ['Remove the unsupported sentence.'] : [],
        }),
        verifyUseful: async () => true,
      };
    };

    try {
      Object.assign(env, { AGENTIC_GRAPH_ENABLED: true });
      Object.assign(env.LLM.RAG_ANSWER, { PROVIDER: 'openai' });
      Object.assign(env.LLM.ANSWER_VERIFICATION, { PROVIDER: 'openai' });
      process.env.ADAPTIVE_TUTORING_MODES_ENABLED = 'true';
      Object.assign(production, { buildProductionDeps: buildDeps });
      await inWorld(world, async () => {
        openAiLlmProvider.generate = async request => {
          const instruction = request.systemPrompt ?? request.userPrompt;
          const mode = modes.find(value => instruction.includes(buildTutoringModeInstruction(value)));
          const revision = request.systemPrompt !== undefined;
          observed.push({ mode: mode ?? 'missing', revision, evidence: request.userPrompt.includes(evidence) });
          return {
            raw: `${revision ? 'Revised' : 'Draft'} ${mode}. ${evidence}`,
            provider: 'openai',
            model: request.model,
            finishReason: 'STOP',
          };
        };
        for (const tutoringMode of modes) {
          const result = await askLectureAgent({
            studentId: STUDENT, lectureId: 4, question, sessionId: sessionOf(4), tutoringMode,
          }, deps);
          if (result.sources.map(chunk => chunk.id).join(',') !== '101') throw new Error('Source changed with style');
          answers.push(result.answer);
        }
      });
      const expected = modes.flatMap(mode => [
        { mode, revision: false, evidence: true },
        { mode, revision: true, evidence: true },
      ]);
      process.env.ADAPTIVE_TUTORING_SOCRATIC_ENABLED = 'true';
      const guided = makeDeps({ outputVerified: false });
      await inWorld(newWorld(), () => askLectureAgent({
        studentId: STUDENT, lectureId: 4, question, sessionId: sessionOf(4), tutoringMode: 'SOCRATIC',
      }, guided.deps));
      const guidedPrompt = guided.spies.generate[0]?.args;
      const savedSummary = 'Saved overview for the active lecture version';
      const summaryWorld = newWorld({ storedSummaries: [{ lectureId: 4, versionId: VERSION_ID, summary: savedSummary }] });
      const summary = await inWorld(summaryWorld, () => askLectureAgent({
        studentId: STUDENT, lectureId: 4, question: 'Give me the key points of this lecture.', sessionId: sessionOf(4), tutoringMode: 'SOCRATIC',
      }, { ...guided.deps, classifyRoute: undefined }));
      return {
        pass: JSON.stringify(observed) === JSON.stringify(expected)
          && answers.every((answer, index) => answer === `Revised ${modes[index]}. ${evidence}`)
          && world.history.length === modes.length
          && guidedPrompt?.[9] === 'SOCRATIC'
          && (guidedPrompt[10] as { stage: number } | undefined)?.stage === 0
          && summary.answer === savedSummary && guided.spies.generate.length === 1,
        detail: observed.map(item => `${item.mode}:${item.revision ? 'revision' : 'draft'}`).join(', '),
      };
    } finally {
      Object.assign(env, { AGENTIC_GRAPH_ENABLED: previousGraph });
      Object.assign(env.LLM.RAG_ANSWER, { PROVIDER: previousAnswerProvider });
      Object.assign(env.LLM.ANSWER_VERIFICATION, { PROVIDER: previousVerifierProvider });
      if (previousFlag === undefined) delete process.env.ADAPTIVE_TUTORING_MODES_ENABLED;
      else process.env.ADAPTIVE_TUTORING_MODES_ENABLED = previousFlag;
      if (previousSocraticFlag === undefined) delete process.env.ADAPTIVE_TUTORING_SOCRATIC_ENABLED;
      else process.env.ADAPTIVE_TUTORING_SOCRATIC_ENABLED = previousSocraticFlag;
      Object.assign(production, { buildProductionDeps: original });
    }
  },
});

cases.push({
  label: 'Application uses the lecture query and verifies the scenario with the graph enabled',
  run: async () => {
    const graphEnabled = env.AGENTIC_GRAPH_ENABLED;
    const application = { retrievalQuery: 'Goal-setting framework and its layers', scenario: 'A data scientist' };
    const query = 'Give me a different example of the lecture goal-setting framework for a data scientist.';
    const evidence = fakeChunk(101, 4, 'Start locally and broaden the scope of your goal step by step.');
    const embedded: string[] = [];
    const world = newWorld();
    const { deps, spies } = makeDeps({
      searchResult: () => [evidence],
      extra: {
        planConceptApplication: async () => ({ kind: 'APPLICATION', application }),
        generateEmbedding: async text => { embedded.push(text); return EMB; },
      },
    });
    try {
      Object.assign(env, { AGENTIC_GRAPH_ENABLED: true });
      const result = await inWorld(world, () => askLectureAgent({
        studentId: STUDENT, lectureId: 4, question: query, sessionId: sessionOf(4),
        stream: { onDelta: () => {}, onReset: () => {} },
      }, deps));
      const generation = spies.generate[0].args;
      return {
        pass: embedded.join() === application.retrievalQuery && generation[0] === query
          && generation[6] === undefined && generation[11] === application
          && spies.output[0]?.application === application
          && result.sources[0]?.id === evidence.id && world.history[0]?.source_chunk_ids.join() === '101'
          && spies.route.length === 0 && spies.traces[0]?.attributes.route === 'CONCEPT_APPLICATION'
          && !kinds(world).some(kind => kind === 'memory-exact-lookup' || kind === 'memory-upsert'),
      };
    } finally {
      Object.assign(env, { AGENTIC_GRAPH_ENABLED: graphEnabled });
    }
  },
});

cases.push({
  label: 'The misspelled request produces only the verified example under its own heading',
  run: async () => {
    const graphEnabled = env.AGENTIC_GRAPH_ENABLED;
    const modeFlag = process.env.ADAPTIVE_TUTORING_MODES_ENABLED;
    const question = 'give me other exmaple for setting a big goal in life other then the photography example disccued in this lecture';
    const embedded: string[] = [];
    const evidence = fakeChunk(101, 4, [
      'Q: What are the layers of setting a big goal in life?',
      'A: Layer 1 = Become a Student',
      '- Layer 2 = Become Best Student of Your Institute',
      '- Layer 3 = Become Best Student of Your City',
      '- Layer 4 = Become a BENCHMARK in Teaching and Learning in the History of Mankind.',
    ].join('\n'));
    const { deps, spies } = makeDeps({
      searchResult: () => [evidence],
      extra: {
        planConceptApplication: async () => { throw new Error('Clear example request should skip semantic planning'); },
        generateEmbedding: async text => { embedded.push(text); return EMB; },
      },
    });
    deps.generateAnswer = async (...args) => {
      spies.generate.push({ args });
      return generateAnswer(...args);
    };
    deps.runOutputGuardrail = async params => {
      spies.output.push(params);
      return runOutputGuardrail(params);
    };
    try {
      Object.assign(env, { AGENTIC_GRAPH_ENABLED: true });
      process.env.ADAPTIVE_TUTORING_MODES_ENABLED = 'true';
      const result = await inWorld(newWorld(), () => askLectureAgent({
        studentId: STUDENT, lectureId: 4, question, sessionId: sessionOf(4), tutoringMode: 'ACADEMIC',
      }, deps));
      const generation = spies.generate[0]?.args;
      const trace = spies.traces[0]?.attributes;
      return {
        pass: embedded.join() === 'setting a big goal in life' && generation?.[0] === question
          && generation?.[9] === 'ACADEMIC' && generation?.[11] === spies.output[0]?.application
          && trace?.route === 'CONCEPT_APPLICATION' && trace.routeSelectionMethod === 'DETERMINISTIC_RULE'
          && trace.answerVerificationVerified === true && result.sources[0]?.id === evidence.id
          && result.answer.startsWith('**A goal in community gardening**')
          && !result.answer.includes('**Lecture framework**') && !result.answer.includes('**Applied example**')
          && (result.answer.match(/^\d+\. /gm) ?? []).length === 4
          && result.answer.includes('Become Best community gardening student of Your City')
          && result.answer.includes('Become a BENCHMARK in community gardening in the History of Mankind'),
      };
    } finally {
      Object.assign(env, { AGENTIC_GRAPH_ENABLED: graphEnabled });
      if (modeFlag === undefined) delete process.env.ADAPTIVE_TUTORING_MODES_ENABLED;
      else process.env.ADAPTIVE_TUTORING_MODES_ENABLED = modeFlag;
    }
  },
});

cases.push({
  label: 'The explicit example rule keeps lecture lookups and context-dependent requests on their usual paths',
  run: async () => ({
    pass: standaloneExampleApplication('Please show me a different exmple of risk assessment.')?.retrievalQuery === 'risk assessment'
      && standaloneExampleApplication('Give me an example of active listening other than the one in the lesson.')?.retrievalQuery === 'active listening'
      && standaloneExampleApplication('Give me a new example of goal setting other than the original example.')?.retrievalQuery === 'goal setting'
      && standaloneExampleApplication('Give me another example of goal setting and include the original steps.') === null
      && standaloneExampleApplication('Give me the example of goal setting the lecturer discussed.') === null
      && standaloneExampleApplication('Give me another example of active listening shown in the lecture.') === null
      && standaloneExampleApplication('Show me another example of this.') === null
      && standaloneExampleApplication('Could you give me a new example of this framework for a nurse?') === null,
  }),
});

cases.push({
  label: 'Only an explicit alternative or a valid follow-up authorizes a new scenario',
  run: async () => {
    const pending = { question: 'Give me another example.', answer: CONCEPT_APPLICATION_CLARIFICATION };
    const pairs = [
      ['Give me an example.', false],
      ['Give me the example the lecturer used.', false],
      ['Give me another example of risk assessment from this lecture.', false],
      ['Give me a different example from the lecture other than the first one.', false],
      ['As a designer, what should my career goal be?', false],
      ['Apply the method to my business.', false],
      ['Explain why the lecturer gave another example.', false],
      ['Do not give me a new example. Give me the original.', false],
      ['Explain the original without adding a new example.', false],
      ['What does “give me another example” mean?', false],
      ['Could I have another example of this?', true],
      ['Please show a different example of goal setting using the lecture framework.', true],
      ['Give me another example of the method discussed in this lecture.', true],
      ['Can you explain the method using a different example?', true],
      ['Give an example of risk assessment apart from the one in the lecture.', true],
      ['Give an example of risk assessment outside this lecture.', true],
      ['Give me a new example and include the lecture steps.', true],
      ['Lecture wali example ke ilawa aik aur example do', true],
      ['Give me another example other than this.', true],
    ] as const;
    const mismatches = pairs.filter(([question, expected]) => isConceptApplicationCandidate(question) !== expected);
    return {
      pass: mismatches.length === 0
        && isConceptApplicationCandidate('The stock-check procedure.', pending)
        && isConceptApplicationCandidate('Another one for a nurse, please.', pending)
        && !isConceptApplicationCandidate('Another one for a nurse, please.')
        && !isConceptApplicationCandidate('Another one.', { question: 'What does the word example mean?', answer: 'A definition.' })
        && !isConceptApplicationCandidate('Another one from this lecture.', pending)
        && !isConceptApplicationCandidate('What is the weather in London?', pending),
      detail: mismatches.map(([question]) => question).join(' | '),
    };
  },
});

cases.push({
  label: 'New scenarios preserve each lecture step and skip examples already used',
  run: async () => {
    const framework = [
      'Goal setting in life. Layer 1: Become a Student',
      'Layer 2: Become Best Student of Your Institute',
      'Layer 3: Become Best Student of Your City',
      'Layer 4: Become a benchmark in Wildlife Conservation within Your Region',
    ].join('\n');
    const request = { retrievalQuery: 'goal setting in life', scenario: '', playback: { previousExample: 'photography' } };
    const result = applySourceFramework(request, [framework], ['Previously we used community gardening.']);
    return {
      pass: !!result && result.includes('A goal in robotics')
        && (result.match(/^\d+\. /gm) ?? []).length === 4
        && result.includes('Best robotics student of Your Institute')
        && result.includes('Best robotics student of Your City')
        && result.includes('benchmark in robotics within Your Region')
        && applySourceFramework(request, [framework.replace(/Layer 3:.*\n/, '')]) === null,
    };
  },
});

cases.push({
  label: 'Advice, external video requests and generic examples stay in the grounded route',
  run: async () => {
    const { deps, spies } = makeDeps({
      outputVerified: false,
      extra: { planConceptApplication: async () => { throw new Error('An ordinary question reached the example planner'); } },
    });
    const world = newWorld();
    const questions = ['What should my career goal be as a designer?', 'Recommend a video about the weather in London.', 'Give me an example of risk assessment.'];
    const answers = await inWorld(world, async () => {
      const replies = [];
      for (const question of questions) replies.push(await ask(4, deps, question));
      return replies;
    });
    return {
      pass: spies.output.length === questions.length
        && spies.output.every(params => params.requireGrounding && !params.application)
        && answers.every(result => result.answer === LECTURE_NOT_FOUND_MESSAGE && result.sources.length === 0)
        && world.history.every(entry => entry.source_chunk_ids.length === 0),
    };
  },
});

cases.push({
  label: 'A different-example request can be clarified and resumed with just the topic',
  run: async () => {
    const world = newWorld();
    const application = { retrievalQuery: 'Shelf stock-check procedure', scenario: '' };
    const histories: string[] = [];
    const { deps, spies } = makeDeps({
      extra: {
        planConceptApplication: async (_question, history) => {
          histories.push(history);
          return history ? { kind: 'APPLICATION', application } : { kind: 'CLARIFY' };
        },
      },
    });
    const [clarification, result] = await inWorld(world, async () => [
      await ask(4, deps, 'Can you give me another example?'),
      await ask(4, deps, 'The stock-check procedure.'),
    ]);
    return {
      pass: clarification.answer === CONCEPT_APPLICATION_CLARIFICATION && clarification.sources.length === 0
        && histories[0] === '' && histories[1]?.includes(CONCEPT_APPLICATION_CLARIFICATION)
        && spies.generate.length === 1 && spies.output[0]?.application === application && result.sources.length > 0
        && spies.traces.map(trace => trace.attributes.responseStatus).join() === 'CLARIFICATION,ANSWERED',
    };
  },
});

cases.push({
  label: 'An application with no verified framework returns the lecture fallback without citations',
  run: async () => {
    const world = newWorld();
    const { deps, spies } = makeDeps({
      outputVerified: false,
      extra: { planConceptApplication: async () => ({
        kind: 'APPLICATION', application: { retrievalQuery: 'Flow-chart method', scenario: 'A clinic' },
      }) },
    });
    const result = await inWorld(world, () => ask(4, deps, 'Show me another example of the flow-chart method in a clinic.'));
    return {
      pass: result.answer === LECTURE_NOT_FOUND_MESSAGE && result.sources.length === 0
        && world.history[0]?.source_chunk_ids.length === 0 && spies.traces[0]?.attributes.responseStatus === 'NOT_FOUND',
    };
  },
});

async function main(): Promise<void> {
  let failures = 0;
  for (const c of cases) {
    try {
      const r = await c.run();
      if (r.pass) console.log(`PASS  ${c.label}${r.detail ? ` (${r.detail})` : ''}`);
      else { failures++; console.log(`FAIL  ${c.label}${r.detail ? ` (${r.detail})` : ''}`); }
    } catch (err) {
      failures++;
      console.log(`FAIL  ${c.label} (threw: ${(err as Error).message})`);
    }
  }
  console.log(`\n${cases.length - failures}/${cases.length} passed`);
  process.exit(failures > 0 ? 1 : 0);
}

main();
