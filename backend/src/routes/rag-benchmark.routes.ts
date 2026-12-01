import { Router, type Response } from 'express';
import { protect, requireRole } from '../middleware/auth.middleware';
import { AppError, describeError } from '../middleware/errorHandler';
import { runGoldenBenchmark } from '../services/evaluation/rag-benchmark-live.service';
import type { AuthenticatedRequest } from '../types';
import { logger } from '../utils/logger';
import { sendError } from '../utils/response';

const router = Router();
const runningAdmins = new Set<string>();

router.post('/evaluate', protect, requireRole('ADMIN'), async (req: AuthenticatedRequest, res: Response) => {
  const adminId = req.user!.id;
  if (runningAdmins.has(adminId)) {
    sendError(res, 'An evaluation is already running for your account.', 409);
    return;
  }
  const { lectureId, datasetVersionId, fingerprint } = req.body ?? {};
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  runningAdmins.add(adminId);
  res.status(200).set({
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
  }).flushHeaders();
  // Write the RAG benchmark data.
  const write = (message: unknown) => {
    if (!controller.signal.aborted) res.write(JSON.stringify(message) + '\n');
  };
  const heartbeat = setInterval(() => {
    if (!controller.signal.aborted) res.write('\n');
  }, 15_000);

  try {
    const run = await runGoldenBenchmark(adminId, lectureId, datasetVersionId, fingerprint, controller.signal,
      (completed, total) => write({ type: 'progress', completed, total }));
    write({ type: 'result', run });
  } catch (error) {
    if (controller.signal.aborted) return;
    if (!(error instanceof AppError)) {
      const details = describeError(error);
      logger.error(`[RAG BENCHMARK] ${details.line}`, details.details ?? {});
    }
    write({ type: 'error', message: error instanceof AppError ? error.message : 'Evaluation could not be completed. Please retry.' });
  } finally {
    clearInterval(heartbeat);
    runningAdmins.delete(adminId);
    if (!controller.signal.aborted) res.end();
  }
});

export default router;
