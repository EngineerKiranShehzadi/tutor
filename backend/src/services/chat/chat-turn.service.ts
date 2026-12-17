import type { PoolClient } from 'pg';
import pool, { query } from '../../config/database';
import { AppError } from '../../middleware/errorHandler';
import type { ChatHistoryEntry } from '../../types';
import { logger } from '../../utils/logger';

// Read the recent session history for prompt.
export const getRecentSessionHistoryForPrompt = async (
  studentId: string, sessionId: number, turns: number, beforeTurnId?: number
): Promise<Pick<ChatHistoryEntry, 'question' | 'answer'>[]> => {
  if (turns <= 0) return [];
  const { rows } = await query<Pick<ChatHistoryEntry, 'question' | 'answer'>>(
    `SELECT question, answer
     FROM chat_history
     WHERE session_id = $1 AND student_id = $2 AND cleared_by_student = FALSE
     ${beforeTurnId === undefined ? '' : `AND (created_at, id) < (
       SELECT created_at, id FROM chat_history WHERE id = $4 AND session_id = $1 AND student_id = $2
     )`}
     ORDER BY created_at DESC, id DESC
     LIMIT $3`,
    beforeTurnId === undefined ? [sessionId, studentId, turns] : [sessionId, studentId, turns, beforeTurnId]
  );
  return rows.reverse();
};

// Touch session updated_at and auto-title from first question
export const touchSession = async (
  studentId: string,
  sessionId: number,
  question: string,
  client: Pick<PoolClient, 'query'> = pool,
): Promise<void> => {
  await client.query(
    `UPDATE chat_sessions
     SET updated_at = NOW(),
         title = CASE WHEN title = 'New Chat' THEN $3 ELSE title END
     WHERE id = $2 AND student_id = $1`,
    [studentId, sessionId, question.slice(0, 80)]
  );
};

export interface ChatTurn {
  studentId:      string;
  lectureId:      number;
  question:       string;
  answer:         string;
  sourceChunkIds: number[];
  sessionId:      number;
  traceId?:       string;
}

export const saveChatEntry = async (
  params: ChatTurn, client: Pick<PoolClient, 'query'> = pool,
): Promise<number> => {
  const { studentId, lectureId, question, answer, sourceChunkIds, sessionId, traceId } = params;

  const { rows } = await client.query<{ id: number }>(
    `INSERT INTO chat_history (student_id, lecture_id, question, answer, source_chunk_ids, session_id, trace_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [studentId, lectureId, question, answer, sourceChunkIds, sessionId, traceId ?? null]
  );
  logger.info(`[CHAT] ✅ Saved chat entry #${rows[0].id} for session #${sessionId}`);
  return rows[0].id;
};

export async function validateRevisedTurn(
  studentId: string, lectureId: number, sessionId: number, turnId: number,
): Promise<void> {
  const { rowCount } = await query(
    `SELECT 1 FROM chat_history WHERE id = $1 AND student_id = $2 AND lecture_id = $3
     AND session_id = $4 AND cleared_by_student = FALSE`,
    [turnId, studentId, lectureId, sessionId],
  );
  if (!rowCount) throw new AppError('This question is no longer in the chat. Refresh and try again.', 409);
}

// The caller holds the session row lock and writes the replacement in the same transaction.
export async function rewindChatHistory(
  client: PoolClient, turn: Pick<ChatTurn, 'studentId' | 'lectureId' | 'sessionId'>, fromTurnId: number,
): Promise<void> {
  const { rowCount } = await client.query(
    `UPDATE chat_history AS history SET cleared_by_student = TRUE
     FROM chat_history AS selected
     WHERE selected.id = $1 AND selected.student_id = $2 AND selected.lecture_id = $3
       AND selected.session_id = $4 AND selected.cleared_by_student = FALSE
       AND history.student_id = $2 AND history.lecture_id = $3 AND history.session_id = $4
       AND history.cleared_by_student = FALSE
       AND (history.created_at, history.id) >= (selected.created_at, selected.id)`,
    [fromTurnId, turn.studentId, turn.lectureId, turn.sessionId],
  );
  if (!rowCount) throw new AppError('This question is no longer in the chat. Refresh and try again.', 409);
  await client.query('DELETE FROM socratic_chat_state WHERE session_id = $1', [turn.sessionId]);
}

export async function saveRevisedChatEntry(turn: ChatTurn, fromTurnId: number): Promise<number> {
  const { studentId, lectureId, sessionId, question } = turn;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rowCount } = await client.query(
      'SELECT id FROM chat_sessions WHERE id = $1 AND student_id = $2 AND lecture_id = $3 FOR UPDATE',
      [sessionId, studentId, lectureId],
    );
    if (!rowCount) throw new AppError('Chat session not found for this lecture.', 404);
    await rewindChatHistory(client, turn, fromTurnId);
    const id = await saveChatEntry(turn, client);
    await touchSession(studentId, sessionId, question, client);
    await client.query('COMMIT');
    return id;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
