import assert from 'node:assert/strict';
import pool, { query } from '../config/database';
import { createChatSession, saveChatEntry } from '../services/chat/chat.service';
import { getActiveDatasetVersionId, lookupAnswerMemory, writeAnswerMemory } from '../services/retrieval/rag-answer-memory.service';
import { createReadyLecture, createTestUser, deleteTestLecture, deleteTestUsers } from './test-fixtures';

async function main() {
  const lectureId = await createReadyLecture(1);
  const students: string[] = [];
  try {
    students.push(await createTestUser('STUDENT'), await createTestUser('STUDENT'));
    const datasetVersionId = await getActiveDatasetVersionId(lectureId);
    assert.ok(datasetVersionId);
    const { rows: [member] } = await query<{ chunk_id: number }>(
      'SELECT chunk_id FROM dataset_version_chunks WHERE version_id = $1 LIMIT 1', [datasetVersionId],
    );
    const question = 'What does fixture concept number one mean?';
    const answer = 'A fixture answer.';
    const sourceChunkIds = [member.chunk_id];
    const generateEmbedding = async () => Array.from({ length: 1024 }, (_, index) => index ? 0 : 1);
    const cache = { lectureId, datasetVersionId, lectureShared: true };
    for (const studentId of students) {
      const session = await createChatSession(studentId, lectureId);
      const historyId = await saveChatEntry({ lectureId, studentId, sessionId: session.id, question, answer, sourceChunkIds });
      assert.equal(await writeAnswerMemory({ ...cache, studentId, sourceChatHistoryId: historyId,
        originalQuestion: question, retrievalQuery: question, questionEmbedding: await generateEmbedding(), answer, sourceChunkIds }), true);
    }
    const count = await query('SELECT 1 FROM rag_answer_memory WHERE lecture_id = $1 AND lecture_shared', [lectureId]);
    assert.equal(count.rowCount, 1);
    const hit = await lookupAnswerMemory({ ...cache, studentId: students[0], question, generateEmbedding });
    assert.equal(hit.hit?.matchType, 'EXACT');
    assert.deepEqual(hit.hit?.sourceChunkIds, sourceChunkIds);
    const miss = await lookupAnswerMemory({ ...cache, datasetVersionId: datasetVersionId + 1,
      studentId: students[0], question, generateEmbedding });
    assert.equal(miss.hit, null);
    console.log('Lecture-shared cache key, update and version isolation passed');
  } finally {
    await deleteTestLecture(lectureId);
    await deleteTestUsers(students);
    await pool.end();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
