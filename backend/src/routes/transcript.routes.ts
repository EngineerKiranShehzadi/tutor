import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { protect, requireRole } from '../middleware/auth.middleware';
import { AppError, asyncHandler } from '../middleware/errorHandler';
import { sendSuccess } from '../utils/response';
import { getLectureTranscript, getLectureTranscriptContents, saveLectureTranscript } from '../services/transcripts/lecture-transcript.service';
import { MAX_TEXT_BYTES } from '../services/transcripts/subtitle-ingestion.service';

const router = Router();
const transcriptExtensions = new Set(['.txt', '.srt', '.vtt']);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: 1, fileSize: MAX_TEXT_BYTES, fields: 0 },
  fileFilter: (_req, file, done) => {
    if (transcriptExtensions.has(path.extname(file.originalname).toLowerCase())) done(null, true);
    else done(new AppError('Choose a timestamped TXT, SRT or VTT transcript.', 400));
  },
}).single('file');

router.use(protect, requireRole('ADMIN'));
router.param('lectureId', (_req, _res, next, value) => {
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 2_147_483_647) {
    next(new AppError('Invalid lecture ID.', 400));
    return;
  }
  next();
});

router.get('/:lectureId', asyncHandler(async (req, res) => {
  const transcript = await getLectureTranscript(Number(req.params.lectureId));
  sendSuccess(res, 'Lecture transcript', { transcript });
}));

router.get('/:lectureId/contents', asyncHandler(async (req, res) => {
  const { limit, offset, search } = req.query;
  const page = await getLectureTranscriptContents(Number(req.params.lectureId), {
    limit: typeof limit === 'string' ? Number(limit) : undefined,
    offset: typeof offset === 'string' ? Number(offset) : undefined,
    search: typeof search === 'string' ? search : undefined,
  });
  sendSuccess(res, 'Transcript contents', page);
}));

router.put('/:lectureId', (req, res, next) => {
  upload(req, res, error => next(error?.code === 'LIMIT_FILE_SIZE'
    ? new AppError('Choose a transcript smaller than 4 MB.', 413)
    : error));
}, asyncHandler(async (req, res) => {
  if (!req.file) throw new AppError('Choose a timestamped TXT, SRT or VTT transcript.', 400);
  const { transcript, unchanged } = await saveLectureTranscript(
    Number(req.params.lectureId), req.file.originalname, req.file.buffer,
  );
  sendSuccess(res, unchanged ? 'This transcript is already saved.' : 'Transcript saved.', { transcript });
}));

export default router;
