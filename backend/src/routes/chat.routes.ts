import { env } from '../config/env';
import { Router, type Response } from 'express';
import { protect } from '../middleware/auth.middleware';
import { AuthenticatedRequest } from '../types';
import { AppError } from '../middleware/errorHandler';
import { askLectureAgent } from '../services/chat/chat.service';
import { enforceAskQuota, AskQuotaExceededError } from '../services/chat/ask-quota.service';
import { logger } from '../utils/logger';
import { toChatSource } from '../services/chat/chat-source';
import { readPlaybackPosition, type PlaybackPosition } from '../services/transcripts/playback-context.service';

const router = Router();

// A single SSE response carries graph progress and the final verified answer.
router.post('/ask-stream', protect, async (req: AuthenticatedRequest, res: Response) => {
  const student = req.user;
  const { lectureId, question, sessionId, tutoringMode, replaceFromTurnId } = (req.body ?? {}) as {
    lectureId?: unknown; question?: unknown; sessionId?: unknown; tutoringMode?: unknown; replaceFromTurnId?: unknown;
  };

  if (!student) { res.status(401).json({ success: false, message: 'Unauthorized' }); return; }
  if (replaceFromTurnId !== undefined && (
    typeof replaceFromTurnId !== 'number' || !Number.isInteger(replaceFromTurnId) ||
    replaceFromTurnId <= 0 || replaceFromTurnId > 2147483647
  )) {
    res.status(400).json({ success: false, message: 'Invalid question to edit' });
    return;
  }
  if (
    !Number.isInteger(lectureId) || !Number.isInteger(sessionId) ||
    typeof question !== 'string' || !question.trim() || question.length > env.INPUT_GUARDRAIL.MAX_CHARS
  ) {
    res.status(400).json({ success: false, message: 'Invalid lectureId, sessionId or question' });
    return;
  }

  // Before the stream opens, so a refusal is a plain 429 the client can show.
  let playback: PlaybackPosition | undefined;
  try {
    playback = readPlaybackPosition(req.body.playback);
    await enforceAskQuota(student.id);
  } catch (err) {
    if (err instanceof AskQuotaExceededError) {
      res.status(429).set('Retry-After', String(err.retryAfterSec)).json({ success: false, message: err.message });
      return;
    }
    if (err instanceof AppError) {
      res.status(err.statusCode).json({ success: false, message: err.message });
      return;
    }
    logger.error('[CHAT-STREAM] Quota check failed', err);
    res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
    return;
  }

  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let clientGone = false;
  res.on('close', () => {
    clientGone = true;
    clearInterval(heartbeat);
  });

  const send = (event: string, data: unknown) => {
    if (clientGone || res.writableEnded) return;
    if (!res.headersSent) {
      res.status(200).set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();
      req.socket.setNoDelay(true);
      heartbeat = setInterval(() => {
        if (!clientGone && !res.writableEnded) res.write(': keep-alive\n\n');
      }, env.CHAT.SSE_HEARTBEAT_MS);
    }
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const { answer, sources, turnId } = await askLectureAgent({
      studentId: student.id,
      lectureId: lectureId as number,
      question:  question.trim(),
      sessionId: sessionId as number,
      tutoringMode,
      replaceFromTurnId,
      playback,
      onStage: stage => send(stage, {}),
    });
    send('final', { answer, sources: sources.map(toChatSource), turnId });
  } catch (err) {
    const message = err instanceof AppError ? err.message : 'Something went wrong. Please try again.';
    if (!(err instanceof AppError)) logger.error('[CHAT-STREAM] Unexpected error', err);
    const status = err instanceof AppError ? err.statusCode : 500;
    if (!clientGone && !res.headersSent) res.status(status).json({ success: false, message });
    else send('error', { message, status });
  } finally {
    clearInterval(heartbeat);
    if (!res.writableEnded) res.end();
  }
});

export default router;
