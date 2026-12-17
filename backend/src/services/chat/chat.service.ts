import { query } from '../../config/database';
import { AppError } from '../../middleware/errorHandler';
import type { ChatHistoryEntry } from '../../types';
import { logger } from '../../utils/logger';

export { askLectureAgent, compactReadinessReason, selectHistoryTurns, LECTURE_NOT_FOUND_MESSAGE } from '../../rag/graph/entry';
export type { AskLectureAgentDeps } from '../../rag/graph/entry';
export { getRecentSessionHistoryForPrompt, saveChatEntry } from './chat-turn.service';

// ── Shared SQL fragment ────────────────────────────────────────
const SOURCES_SQL = `COALESCE(
  (SELECT json_agg(json_build_object(
     'id', c.id, 'lecture_id', c.lecture_id, 'start_time', c.start_time, 'source_locator', c.source_locator
   ))
   FROM lecture_qna_chunks c
   WHERE c.lecture_id = ch.lecture_id AND c.id = ANY(ch.source_chunk_ids)
  ), '[]'::json
) AS sources_detail`;

// ── SESSION CRUD ───────────────────────────────────────────────

export interface ChatSession {
  id:            number;
  title:         string;
  messageCount:  number;
  firstQuestion: string | null;
  createdAt:     string;
  updatedAt:     string;
}

// Create the chat session.
export const createChatSession = async (
  studentId: string,
  lectureId: number
): Promise<ChatSession> => {
  const { rows } = await query<{ id: number; title: string; created_at: Date; updated_at: Date }>(
    `INSERT INTO chat_sessions (student_id, lecture_id, title)
     VALUES ($1, $2, 'New Chat')
     RETURNING id, title, created_at, updated_at`,
    [studentId, lectureId]
  );
  const r = rows[0];
  logger.info(`[CHAT] 🆕 Created session #${r.id} for student ${studentId} lecture ${lectureId}`);
  return { id: r.id, title: r.title, messageCount: 0, firstQuestion: null, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString() };
};

// Read the chat sessions.
export const getChatSessions = async (
  studentId: string,
  lectureId: number
): Promise<ChatSession[]> => {
  const { rows } = await query<{
    id: number; title: string; created_at: Date; updated_at: Date;
    message_count: string; first_question: string | null;
  }>(
    `SELECT cs.id, cs.title, cs.created_at, cs.updated_at,
       COUNT(ch.id)::text  AS message_count,
       (SELECT ch2.question
        FROM chat_history ch2
        WHERE ch2.session_id = cs.id AND ch2.cleared_by_student = FALSE
        ORDER BY ch2.created_at ASC LIMIT 1) AS first_question
     FROM chat_sessions cs
     LEFT JOIN chat_history ch ON ch.session_id = cs.id AND ch.cleared_by_student = FALSE
     WHERE cs.student_id = $1 AND cs.lecture_id = $2
     GROUP BY cs.id
     ORDER BY cs.updated_at DESC`,
    [studentId, lectureId]
  );
  return rows.map(r => ({
    id:            r.id,
    title:         r.title,
    messageCount:  parseInt(r.message_count ?? '0', 10),
    firstQuestion: r.first_question ?? null,
    createdAt:     r.created_at.toISOString(),
    updatedAt:     r.updated_at.toISOString(),
  }));
};

// Read the session history.
export const getSessionHistory = async (
  studentId: string,
  sessionId: number
): Promise<ChatHistoryEntry[]> => {
  const { rows } = await query<ChatHistoryEntry>(
    `SELECT ch.*, ${SOURCES_SQL}
     FROM chat_history ch
     WHERE ch.session_id = $1 AND ch.student_id = $2 AND ch.cleared_by_student = FALSE
     ORDER BY ch.created_at ASC, ch.id ASC`,
    [sessionId, studentId]
  );
  return rows;
};

// Delete the chat session.
export const deleteChatSession = async (
  studentId: string,
  sessionId: number
): Promise<boolean> => {
  await query(
    `UPDATE chat_history SET cleared_by_student = TRUE
     WHERE session_id = $1 AND student_id = $2`,
    [sessionId, studentId]
  );
  const { rowCount } = await query(
    `DELETE FROM chat_sessions WHERE id = $1 AND student_id = $2`,
    [sessionId, studentId]
  );
  logger.info(`[CHAT] 🗑️  Deleted session #${sessionId} for student ${studentId}`);
  return (rowCount ?? 0) > 0;
};

// Rename the chat session.
export const renameChatSession = async (
  studentId: string,
  sessionId: number,
  title: string
): Promise<boolean> => {
  const { rowCount } = await query(
    `UPDATE chat_sessions SET title = $3 WHERE id = $1 AND student_id = $2`,
    [sessionId, studentId, title]
  );
  logger.info(`[CHAT] ✏️  Renamed session #${sessionId} to "${title.slice(0, 40)}"`);
  return (rowCount ?? 0) > 0;
};

// Read the chat history.
// ── LEGACY HELPERS (kept for ChatDrawer / admin analytics) ────
export const getChatHistory = async (
  studentId: string,
  lectureId: number
): Promise<ChatHistoryEntry[]> => {
  const { rows } = await query<ChatHistoryEntry>(
    `SELECT ch.*, ${SOURCES_SQL}
     FROM chat_history ch
     WHERE ch.student_id = $1 AND ch.lecture_id = $2 AND ch.cleared_by_student = FALSE
     ORDER BY ch.created_at ASC`,
    [studentId, lectureId]
  );
  return rows;
};

// Clear the chat.
export const clearChat = async (studentId: string, lectureId: number): Promise<void> => {
  // Hide old history and remove the matching Socratic topics as one unit.
  // Student ownership and lecture scope are enforced in BOTH statements.
  const { default: pool } = await import('../../config/database');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE chat_history SET cleared_by_student = TRUE
       WHERE student_id = $1 AND lecture_id = $2 AND cleared_by_student = FALSE`,
      [studentId, lectureId]
    );
    await client.query(
      `DELETE FROM rag_clarification_checkpoints checkpoint USING chat_sessions session
       WHERE checkpoint.session_id = session.id AND session.student_id = $1 AND session.lecture_id = $2
         AND (checkpoint.lease_token IS NULL OR checkpoint.lease_expires_at <= NOW())`,
      [studentId, lectureId]
    );
    if (process.env.ADAPTIVE_TUTORING_SOCRATIC_ENABLED === 'true') {
      await client.query(
        'DELETE FROM socratic_chat_state WHERE student_id=$1 AND lecture_id=$2',
        [studentId, lectureId]
      );
    }
    await client.query('COMMIT');
  } catch(err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally { client.release(); }
};

// Delete the chat entry.
export const deleteChatEntry = async (studentId: string, entryId: number): Promise<boolean> => {
  const { rowCount } = await query(
    `UPDATE chat_history SET cleared_by_student = TRUE
     WHERE id = $1 AND student_id = $2 AND cleared_by_student = FALSE`,
    [entryId, studentId]
  );
  return (rowCount ?? 0) > 0;
};

// Rename the chat entry.
export const renameChatEntry = async (studentId: string, entryId: number, label: string): Promise<boolean> => {
  const { rowCount } = await query(
    `UPDATE chat_history SET display_label = $3
     WHERE id = $1 AND student_id = $2 AND cleared_by_student = FALSE`,
    [entryId, studentId, label]
  );
  return (rowCount ?? 0) > 0;
};

// Read the paginated chat history.
export const getPaginatedChatHistory = async (
  studentId: string,
  lectureId: number,
  limit: number,
  offset: number
): Promise<{ entries: ChatHistoryEntry[]; total: number }> => {
  const [{ rows }, { rows: countRows }] = await Promise.all([
    query<ChatHistoryEntry>(
      `SELECT ch.*, ${SOURCES_SQL}
       FROM chat_history ch
       WHERE ch.student_id = $1 AND ch.lecture_id = $2 AND ch.cleared_by_student = FALSE
       ORDER BY ch.created_at DESC LIMIT $3 OFFSET $4`,
      [studentId, lectureId, limit, offset]
    ),
    query<{ count: string }>(
      `SELECT COUNT(*) FROM chat_history WHERE student_id = $1 AND lecture_id = $2 AND cleared_by_student = FALSE`,
      [studentId, lectureId]
    ),
  ]);
  return { entries: rows, total: parseInt(countRows[0].count, 10) };
};

// Search the chat history.
export const searchChatHistory = async (
  studentId: string,
  lectureId: number,
  searchQuery: string
): Promise<ChatHistoryEntry[]> => {
  const trimmed = searchQuery.trim();
  if (!trimmed) return [];
  const words  = trimmed.split(/\s+/).filter(Boolean);
  const params: (string | number)[] = [studentId, lectureId];
  const wordClauses = words.map(word => {
    const escaped = word.replace(/[.*+?[\]{}()|^$\\]/g, '\\$&');
    const pattern  = `\\m${escaped}\\M`;
    const idx      = params.length + 1;
    params.push(pattern);
    return `(ch.question ~* $${idx} OR ch.answer ~* $${idx} OR COALESCE(ch.display_label,'') ~* $${idx})`;
  });
  const { rows } = await query<ChatHistoryEntry>(
    `SELECT ch.*, ${SOURCES_SQL}
     FROM chat_history ch
     WHERE ch.student_id = $1 AND ch.lecture_id = $2 AND ch.cleared_by_student = FALSE
       AND (${wordClauses.join(' AND ')})
     ORDER BY ch.created_at DESC LIMIT 50`,
    params
  );
  return rows;
};
