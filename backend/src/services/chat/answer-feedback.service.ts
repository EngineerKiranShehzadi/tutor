import { query } from '../../config/database';
import { AppError } from '../../middleware/errorHandler';
import type { AnswerFeedback } from '../../types';

export async function setAnswerFeedback(studentId: string, turnId: number, feedback: AnswerFeedback | null) {
  const { rows } = await query<{ answer_feedback: AnswerFeedback | null }>(
    `UPDATE chat_history SET answer_feedback = $3
     WHERE id = $1 AND student_id = $2 AND cleared_by_student = FALSE
     RETURNING answer_feedback`,
    [turnId, studentId, feedback],
  );
  if (!rows[0]) throw new AppError('This answer is no longer in the chat.', 404);
  return rows[0].answer_feedback;
}

export async function getAnswerFeedbackCounts(lectureId?: number | null) {
  const { rows } = await query<{ thumbsUp: number; thumbsDown: number }>(
    `SELECT COUNT(*) FILTER (WHERE answer_feedback = 'THUMBS_UP')::int AS "thumbsUp",
            COUNT(*) FILTER (WHERE answer_feedback = 'THUMBS_DOWN')::int AS "thumbsDown"
     FROM chat_history
     WHERE answer_feedback IS NOT NULL${lectureId == null ? '' : ' AND lecture_id = $1'}`,
    lectureId == null ? [] : [lectureId],
  );
  return rows[0];
}
