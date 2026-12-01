import { Router } from 'express';
import authRoutes    from './auth.routes';
import datasetRoutes from './dataset.routes';
import transcriptRoutes from './transcript.routes';
import cloDocumentRoutes from './clo-document.routes';
import observabilityRoutes from './observability.routes';
import monitorRoutes from './monitor.routes';
import chatRoutes    from './chat.routes';
import retrievalWarmupRoutes from './retrieval-warmup.routes';
import ragBenchmarkRoutes from './rag-benchmark.routes';
import adminExportRoutes from './admin-export.routes';
import { logger }    from '../utils/logger';
import { checkLiveness, checkReadiness } from '../observability/health.service';

const router = Router();

router.use('/auth',     authRoutes);
router.use('/datasets', datasetRoutes);
router.use('/transcripts', transcriptRoutes);
router.use('/clo-documents', cloDocumentRoutes);
router.use('/observability/monitor', monitorRoutes);
router.use('/observability', observabilityRoutes);
router.use('/chat/retrieval-warmup', retrievalWarmupRoutes);
router.use('/chat',     chatRoutes);
router.use('/rag-benchmarks', ragBenchmarkRoutes);
router.use('/admin/exports', adminExportRoutes);

// Preserved unchanged for backward compatibility — existing callers
// (uptime pings, deploy scripts) keep working exactly as before.
router.get('/health', (_req, res) => {
  logger.info('[HEALTH] ✅ Health check OK');
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Lightweight — only confirms the process is alive, no dependency checks.
router.get('/health/live', (_req, res) => {
  res.json(checkLiveness());
});

// Checks every dependency required to answer a lecture question. Never
// exposes raw provider errors — only safe status/latency/error-code.
// 503 when any of them is down (`unhealthy`); 200 for `healthy` and for
// `degraded`, which only means "unverified" (see health.service.ts).
router.get('/health/ready', async (_req, res) => {
  try {
    const result = await checkReadiness();
    const httpStatus = result.status === 'unhealthy' ? 503 : 200;
    res.status(httpStatus).json(result);
  } catch (err) {
    logger.error('[HEALTH] Readiness check itself failed unexpectedly', err);
    res.status(503).json({ status: 'unhealthy', checkedAt: new Date().toISOString(), components: {} });
  }
});

export default router;
