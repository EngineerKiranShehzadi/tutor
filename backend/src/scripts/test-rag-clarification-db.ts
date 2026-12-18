import assert from 'node:assert/strict';
import { assertThrowawayDb } from './test-db-guard-lib';
import pool, { query } from '../config/database';
import { createChatSession, saveChatEntry } from '../services/chat/chat.service';
import { askLectureAgent, LECTURE_NOT_FOUND_MESSAGE, type AskLectureAgentDeps } from '../rag/graph/entry';
import { PostgresCheckpointer } from '../rag/graph/postgres-checkpointer';
import { parseQueryAnalysis } from '../rag/graph/query-analysis';
import { finalizeFixedReply } from '../rag/guardrails/output/output-guardrail.service';
import { searchChunksFts } from '../services/retrieval/fulltext-search.service';

assertThrowawayDb('test-rag-clarification-db');

async function main() {
  const [{ id: lectureId }] = (await query<{ id: number }>(
    "INSERT INTO lectures (title, status) VALUES ('Clarification DB test', 'READY') RETURNING id",
  )).rows;
  const [{ id: studentId }] = (await query<{ id: string }>(
    "INSERT INTO users (name, email, password_hash) VALUES ('Graph Test', $1, 'offline') RETURNING id",
    [`rag-clarification-${lectureId}@example.invalid`],
  )).rows;
  try {
    const session = await createChatSession(studentId, lectureId);
    const keys = { studentId, lectureId, sessionId: session.id };
    let analysisCalls = 0;
    let searched = 0;
    const queries: string[] = [];
    const deps: AskLectureAgentDeps = {
      persistentCheckpoints: true,
      onTraceComplete: () => {},
      datasetVersionId: 42,
      getLectureReadiness: async () => ({ ready: true, reason: 'test' }),
      getAgentProfile: async () => ({ status: 'FOUND', profile: {
        lecture_id: lectureId, agent_name: 'Tutor', instructions: 'Use lecture evidence only.',
        is_active: true, created_at: new Date(), updated_at: new Date(),
      } }),
      runInputGuardrails: async question => ({ action: 'ALLOW', sanitizedInput: question }),
      analyzeQuery: async input => {
        analysisCalls++;
        if (analysisCalls === 1) assert.equal(input.clarificationAllowed, true);
        else {
          assert.equal(input.clarificationAllowed, false);
          assert.match(input.question, /What are its steps\?\nClarification: The review process/);
        }
        return { category: 'fact', needsClarification: true, clarifyingQuestion: 'Which process do you mean?',
          standaloneQuery: 'review process steps', subQueries: [], source: 'llm' };
      },
      retryQuestion: async input => {
        assert.deepEqual(input.triedQueries, ['review process steps']);
        assert.match(input.graderFeedback, /NO_VECTOR_CANDIDATES/);
        return { query: input.triedQueries[0], expansions: [] };
      },
      generateEmbedding: async query => { queries.push(query); return [1]; },
      generateAnswer: async () => { throw new Error('Empty retrieval must not call generation'); },
      searchChunks: async (_embedding, _lecture, _limit, version) => {
        searched++;
        assert.equal(version, 42);
        return [];
      },
    };
    const first = await askLectureAgent({ ...keys, question: 'What are its steps?' }, deps);
    assert.equal(first.answer, 'Which process do you mean?');
    assert.equal(searched, 0);

    const held = await PostgresCheckpointer.open(keys);
    assert.ok(held);
    assert.equal(held.hasClarification, true);
    await assert.rejects(() => PostgresCheckpointer.open(keys), { statusCode: 409 });
    await held.close('keep');

    // An edit that itself asks for clarification must not steal the original
    // pending clarification or remove the student's chat.
    const clarificationEdit = await askLectureAgent({ ...keys, replaceFromTurnId: first.turnId, question: 'Which one?' }, {
      ...deps, analyzeQuery: async () => ({ category: 'followup', source: 'llm', needsClarification: true,
        standaloneQuery: 'Which one?', subQueries: [], clarifyingQuestion: 'Which topic?' }),
    });
    assert.equal(clarificationEdit.turnId, undefined);
    assert.equal(clarificationEdit.answer, 'Which topic?');
    const result = await askLectureAgent({ ...keys, question: 'The review process' }, deps);
    assert.match(result.answer, /could not find/i);
    assert.equal(analysisCalls, 2);
    assert.equal(searched, 2);
    assert.equal(queries.length, 2);
    assert.notEqual(queries[0], queries[1]);
    assert.equal((await query('SELECT 1 FROM rag_clarification_checkpoints WHERE session_id = $1', [session.id])).rowCount, 0);
    console.log('PostgreSQL clarification pause, ownership, locking and resumption passed');

    const original = await saveChatEntry({ ...keys, question: 'When was the lab founded?',
      answer: 'The lab opened in 2005.', sourceChunkIds: [1] });
    const later = await saveChatEntry({ ...keys, question: 'What else?', answer: 'Later reply', sourceChunkIds: [] });
    const visible = async () => (await query<{ id: number }>(
      'SELECT id FROM chat_history WHERE session_id = $1 AND NOT cleared_by_student ORDER BY id', [session.id],
    )).rows.map(row => row.id);
    const before = await visible();
    const edit = { ...keys, replaceFromTurnId: original, question: 'When did the lab open and what were its grants?' };
    const parts = ['Lab opening', 'Lab grants'];
    const history = { id: 1, lecture_id: lectureId, topic: null, answer: 'Lab opened in 2005', question: 'Lab',
      chunk_text: 'Lab opened in 2005', keywords: null, start_time: null, end_time: null };
    const grants = { ...history, id: 2, answer: 'Grants\nTwo awards', chunk_text: 'Grants\nTwo awards' };
    const searches: string[] = [];
    const editing: AskLectureAgentDeps = {
      ...deps,
      analyzeQuery: async input => {
        assert.ok(!input.history.some(turn => /Later reply|lab opened/.test(turn.answer)));
        return { category: 'fact', source: 'llm', standaloneQuery: input.question, subQueries: parts,
          needsClarification: false, clarifyingQuestion: '' };
      },
      lookupAnswerMemory: async () => { throw new Error('Multipart questions must bypass memory'); },
      searchChunks: async (_embedding, _lecture, _limit, version) => {
        assert.equal(version, 42);
        return [history, grants];
      },
      rerankChunks: async q => {
        searches.push(q);
        return [{ ...history, rerankScore: .8 }, { ...grants, rerankScore: q === 'grants' ? .75 : .2 }];
      },
      retryQuestion: async () => ({ query: 'Another query', expansions: [] }),
      generateAnswer: async (...args) => {
        assert.deepEqual(args[12], parts);
        assert.deepEqual(args[1].map(c => c.id).sort(), [1, 2]);
        return 'The lab opened in 2005 and received two awards.';
      },
      runOutputGuardrail: async input => {
        assert.deepEqual(input.requestedAspects, parts);
        return finalizeFixedReply(input.draftAnswer);
      },
    };
    const absent = await askLectureAgent(edit, { ...editing, searchChunks: async () => [] });
    assert.equal(absent.turnId, undefined);
    assert.match(absent.answer, /could not find/i);
    assert.deepEqual(await visible(), before);
    // A failed lookup isn't evidence that the topic is absent. Keep the
    // healthy result through the retry and leave the original turn intact.
    const outage = await askLectureAgent(edit, {
      ...editing,
      rerankChunks: async q => {
        if (q !== parts[0]) throw new Error('Temporary reranker failure');
        return [{ ...history, rerankScore: .85 }];
      },
      generateAnswer: async (...args) => {
        assert.deepEqual(args[1].map(c => c.id), [history.id]);
        assert.deepEqual(args[4], []);
        assert.deepEqual(args[8], [parts[1]]);
        return 'The lab opened in 2005. The grants could not be retrieved right now.';
      },
    });
    assert.match(outage.answer, /2005.*could not be retrieved/);
    assert.equal(outage.turnId, undefined);
    assert.deepEqual(await visible(), before);
    for (const verified of [false, true]) {
      const incomplete = await askLectureAgent(edit, { ...editing, runOutputGuardrail: async () => ({
        ...await finalizeFixedReply(verified ? 'Two awards. Opening date unavailable.' : 'Unable to verify.'),
        verified, hasUnansweredParts: verified,
      }) });
      assert.equal(incomplete.turnId, undefined);
      assert.deepEqual(await visible(), before);
    }
    await assert.rejects(() => askLectureAgent(edit, { ...editing, runOutputGuardrail: async () => ({
      ...await finalizeFixedReply(''), verified: false, verificationUnavailable: true, reason: 'VERIFIER_TIMEOUT',
    }) }), { statusCode: 503 });
    assert.deepEqual(await visible(), before);
    searches.length = 0;
    const revised = await askLectureAgent(edit, editing);
    assert.ok(revised.turnId);
    assert.deepEqual(searches.sort(), [...parts, 'grants'].sort());
    assert.deepEqual(await visible(), [...before.filter(id => id !== original && id !== later), revised.turnId]);
    await assert.rejects(() => askLectureAgent(edit, editing), { statusCode: 409 });
    console.log('PostgreSQL edit rollback, partial reply, verifier outage, heading retry and successful replacement passed');

    // Replay the ranking failure: the requested list was seventh with the
    // title-heavy rewrite, outside the five passages sent to generation.
    const question = 'can you give three uses of text generation from the lecture';
    const rewrite = 'Three uses of text generation presented in Lecture 4, Prompt Engineering Techniques for Text Generation';
    const ranked = [.833, .703, .678, .665, .652, .651, .617].map((rerankScore, index) => {
      const answer = index === 6 ? 'Content creation\nSummarization\nCode generation' : 'Lecture overview ' + index;
      return { ...history, id: index + 1, answer, chunk_text: answer, rerankScore };
    });
    let savedVersion: string | undefined;
    const listReply = await askLectureAgent({ ...keys, question }, {
      ...deps,
      analyzeQuery: async input => parseQueryAnalysis(JSON.stringify({
        category: 'fact', standalone_query: rewrite, sub_queries: [], needs_clarification: false,
      }), input)!,
      lookupAnswerMemory: async (params, options) => {
        assert.equal(params.question, question);
        assert.equal(options?.semanticEnabled, false);
        return { hit: null, lookupFailed: false, datasetVersionId: 42, embedding: null };
      },
      writeAnswerMemory: async params => { savedVersion = params.answerPromptVersion; },
      searchChunks: async () => ranked,
      rerankChunks: async q => {
        if (q === rewrite) return ranked;
        assert.equal(q, 'use cases of text generation');
        return [{ ...ranked[6], rerankScore: .94 }, ...ranked.slice(0, 6)];
      },
      generateAnswer: async (originalQuestion, evidence) => {
        assert.equal(originalQuestion, question);
        assert.equal(evidence.length, 5);
        return evidence.find(chunk => chunk.id === 7)?.answer ?? 'I could not find this information in this lecture.';
      },
      runOutputGuardrail: async input => {
        assert.equal(input.question, question);
        assert.ok(input.evidenceTexts.includes(ranked[6].answer));
        return finalizeFixedReply(input.draftAnswer);
      },
    });
    assert.equal(listReply.answer, ranked[6].answer);
    assert.ok(savedVersion?.endsWith('+list:1'));
    console.log('Counted list retrieval, original answer request and exact cache scope passed');

    // A non-list question. The directly stated choice ranks seventh and
    // the five highest-scoring passages only describe the scenario.
    const choice = 'Which method was chosen for the workshop?';
    const choices = [.736, .695, .673, .657, .611, .581, .53, .49].map((rerankScore, i) => {
      const answer = i === 6 ? 'Chosen method\nPeer review' : 'Workshop background ' + i;
      return { ...history, id: i + 1, answer, chunk_text: answer, rerankScore };
    });
    const direct: AskLectureAgentDeps = {
      ...deps,
      analyzeQuery: async () => ({ category: 'fact', source: 'llm', standaloneQuery: 'Workshop method',
        subQueries: [], needsClarification: false, clarifyingQuestion: '' }),
      lookupAnswerMemory: async () => ({ hit: null, lookupFailed: false, datasetVersionId: 42, embedding: null }),
      writeAnswerMemory: async () => false,
      searchChunks: async () => choices,
      rerankChunks: async (_q, candidates) => candidates,
      gradeRetrieval: async (q, candidates) => {
        assert.ok(q.includes(choice));
        assert.deepEqual(candidates.map(c => c.id), [1, 2, 3, 4, 5, 6, 7]);
        return { relevant: true, complete: true, supporting: [8, -1, 7, 7, 3.5], missing: '' };
      },
      generateAnswer: async (q, evidence) => {
        assert.equal(q, choice);
        assert.equal(evidence[0].id, 7);
        assert.equal(evidence.length, 5);
        assert.ok(!evidence.some(c => c.id === 8));
        return 'Peer review';
      },
      runOutputGuardrail: async input => {
        assert.equal(input.evidenceTexts[0], choices[6].answer);
        assert.equal(input.evidenceTexts.length, 5);
        return finalizeFixedReply(input.draftAnswer);
      },
    };
    const promoted = await askLectureAgent({ ...keys, question: choice }, direct);
    assert.equal(promoted.answer, 'Peer review');
    for (const scenario of ['partial', 'refusal', 'unsupported', 'absent']) {
      let attempts = 0, generations = 0, checks = 0;
      const previous = await visible();
      const reply = await askLectureAgent({ ...keys, question: choice }, {
        ...direct,
        searchChunks: async (_vector, lecture, _limit, version) => {
          assert.equal(lecture, lectureId);
          assert.equal(version, 42);
          if (++attempts === 1) return choices.slice(0, 1);
          if (scenario !== 'partial') return choices.slice(6);
          // A full page of higher scores on the follow-up query must not
          // evict the previously supported fact from the grading pool.
          return [choices[6], ...choices, ...choices.slice(0, 3)].map((c, index) => ({
            ...c, id: index + 7, answer: c.answer + ' ' + index, rerankScore: .99 - index / 100,
          }));
        },
        gradeRetrieval: async (_q, candidates) => {
          if (attempts === 2 && scenario === 'partial') {
            assert.equal(candidates.length, 10);
            assert.deepEqual(candidates.slice(0, 2).map(c => c.id), [1, 7]);
          }
          const complete = attempts === 2 || scenario !== 'partial';
          return { relevant: true, complete, missing: complete ? '' : 'Chosen method' };
        },
        retryQuestion: async input => {
          assert.equal(input.question, choice);
          assert.equal(input.triedQueries.length, 1);
          if (scenario === 'partial') assert.equal(input.graderFeedback, 'Chosen method');
          return { query: 'Chosen method', expansions: [] };
        },
        generateAnswer: async (_q, evidence) => {
          generations++;
          if (scenario === 'partial') assert.ok(evidence.some(c => c.id === 1));
          if (attempts === 1 && scenario === 'unsupported') return 'Unsupported guess';
          return scenario !== 'absent' && evidence.some(c => c.id === 7) ? 'Peer review' : LECTURE_NOT_FOUND_MESSAGE;
        },
        runOutputGuardrail: async input => {
          checks++;
          if (input.draftAnswer === 'Unsupported guess') return {
            ...await finalizeFixedReply(LECTURE_NOT_FOUND_MESSAGE), verified: false, reason: 'REVISED_BUT_UNVERIFIED',
          };
          return finalizeFixedReply(input.draftAnswer);
        },
      });
      assert.equal(attempts, 2);
      assert.equal(generations, scenario === 'partial' ? 1 : 2);
      assert.equal(checks, generations);
      assert.equal(reply.answer, scenario === 'absent' ? LECTURE_NOT_FOUND_MESSAGE : 'Peer review');
      assert.deepEqual(await visible(), [...previous, reply.turnId]);
    }
    console.log('Evidence promotion, incomplete grades, refusal recovery, verification and bounded retries passed');

    const version = (await query<{ id: number }>(`INSERT INTO dataset_versions
      (lecture_id, version_no, status, embedding_model_version, chunking_config_version)
      VALUES ($1, 1, 'SUPERSEDED', 'test', 'test') RETURNING id`, [lectureId])).rows[0].id;
    const topic = 'Design choices for a thermal sensor';
    const chunk = (await query<{ id: number }>(`INSERT INTO lecture_qna_chunks
      (lecture_id, topic, question, answer, chunk_text)
      VALUES ($1, $2, 'Source excerpt: lab.docx', 'Use a ceramic housing', 'Use a ceramic housing') RETURNING id`,
    [lectureId, topic])).rows[0].id;
    await query("INSERT INTO dataset_version_chunks(version_id,chunk_id,qa_id,chunk_index) VALUES ($1,$2,'sensor',0)", [version, chunk]);
    for (const text of [topic, 'Which housing material was chosen for the thermal sensor?', 'thermal sensor " OR ?']) {
      assert.deepEqual((await searchChunksFts(text, lectureId, 5, version)).map(c => c.id), [chunk]);
    }
    assert.deepEqual(await searchChunksFts(topic, lectureId, 5, -1), []);
    assert.deepEqual(await searchChunksFts(topic, -1, 5, version), []);
    assert.deepEqual(await searchChunksFts('unrelated dinosaur', lectureId, 5, version), []);
    console.log('Full-text search of topics, partial wording, lecture and version isolation passed');
  } finally {
    await query('DELETE FROM users WHERE id = $1', [studentId]);
    await query('DELETE FROM lectures WHERE id = $1', [lectureId]);
    await pool.end();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
