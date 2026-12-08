import { query } from '../../config/database';
import type { ChatHistoryEntry } from '../../types';
import { logger } from '../../utils/logger';

// Read the recent session history for prompt.
export const getRecentSessionHistoryForPrompt = async (
  studentId: string, sessionId: number, turns: number
): Promise<Pick<ChatHistoryEntry, 'question' | 'answer'>[]> => {
  if (turns <= 0) return [];
  const { rows } = await query<Pick<ChatHistoryEntry, 'question' | 'answer'>>(
    `SELECT question, answer
     FROM chat_history
     WHERE session_id = $1 AND student_id = $2 AND cleared_by_student = FALSE
     ORDER BY created_at DESC, id DESC
     LIMIT $3`,
    [sessionId, studentId, turns]
  );
  return rows.reverse();
};

// Touch session updated_at and auto-title from first question
export const touchSession = async (
  studentId: string,
  sessionId: number,
  question: string
): Promise<void> => {
  await query(
    `UPDATE chat_sessions
     SET updated_at = NOW(),
         title = CASE WHEN title = 'New Chat' THEN $3 ELSE title END
     WHERE id = $2 AND student_id = $1`,
    [studentId, sessionId, question.slice(0, 80)]
  );
};

// Save the chat entry.
// ── SAVE CHAT ENTRY ────────────────────────────────────────────
export const saveChatEntry = async (params: {
  studentId:      string;
  lectureId:      number;
  question:       string;
  answer:         string;
  sourceChunkIds: number[];
  sessionId:      number;
  traceId?:       string;
}): Promise<number> => {
  const { studentId, lectureId, question, answer, sourceChunkIds, sessionId, traceId } = params;

  const { rows } = await query<{ id: number }>(
    `INSERT INTO chat_history (student_id, lecture_id, question, answer, source_chunk_ids, session_id, trace_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id`,
    [studentId, lectureId, question, answer, sourceChunkIds, sessionId, traceId ?? null]
  );
  logger.info(`[CHAT] ✅ Saved chat entry #${rows[0].id} for session #${sessionId}`);
  return rows[0].id;
};
