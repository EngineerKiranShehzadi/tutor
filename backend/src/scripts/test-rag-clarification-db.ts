import assert from 'node:assert/strict';
import { assertThrowawayDb } from './test-db-guard-lib';
import pool, { query } from '../config/database';
import { createChatSession } from '../services/chat/chat.service';
import { askLectureAgent, type AskLectureAgentDeps } from '../rag/graph/entry';
import { PostgresCheckpointer } from '../rag/graph/postgres-checkpointer';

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

    const result = await askLectureAgent({ ...keys, question: 'The review process' }, deps);
    assert.match(result.answer, /could not find/i);
    assert.equal(analysisCalls, 2);
    assert.equal(searched, 2);
    assert.equal(queries.length, 2);
    assert.notEqual(queries[0], queries[1]);
    assert.equal((await query('SELECT 1 FROM rag_clarification_checkpoints WHERE session_id = $1', [session.id])).rowCount, 0);
    console.log('PostgreSQL clarification pause, ownership, locking and resumption passed');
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
