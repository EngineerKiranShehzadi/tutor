import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { protect, requireRole } from '../middleware/auth.middleware';
import { AppError } from '../middleware/errorHandler';
import { sendSuccess } from '../utils/response';
import { getLectureTranscript, getLectureTranscriptContents, saveLectureTranscript } from '../services/transcripts/lecture-transcript.service';

const router = Router();
const transcriptExtensions = new Set(['.txt', '.srt', '.vtt']);
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { files: 1, fileSize: 4_000_000 },
  fileFilter: (_req, file, done) => {
    if (transcriptExtensions.has(path.extname(file.originalname).toLowerCase())) done(null, true);
    else done(new AppError('Choose a timestamped TXT, SRT or VTT transcript.', 400));
  },
});

router.use(protect, requireRole('ADMIN'));
router.param('lectureId', (_req, _res, next, value) => {
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 2_147_483_647) {
    next(new AppError('Invalid lecture ID.', 400));
    return;
  }
  next();
});

router.get('/:lectureId', async (req, res, next) => {
  try {
    const transcript = await getLectureTranscript(Number(req.params.lectureId));
    sendSuccess(res, 'Lecture transcript', { transcript });
  } catch (error) {
    next(error);
  }
});

router.get('/:lectureId/contents', async (req, res, next) => {
  try {
    const { limit, offset, search } = req.query;
    const page = await getLectureTranscriptContents(Number(req.params.lectureId), {
      limit: typeof limit === 'string' ? Number(limit) : undefined,
      offset: typeof offset === 'string' ? Number(offset) : undefined,
      search: typeof search === 'string' ? search : undefined,
    });
    sendSuccess(res, 'Transcript contents', page);
  } catch (error) {
    next(error);
  }
});

router.put('/:lectureId', upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw new AppError('Choose a timestamped TXT, SRT or VTT transcript.', 400);
    const lectureId = Number(req.params.lectureId);
    const result = await saveLectureTranscript(lectureId, req.file.originalname, req.file.buffer);
    const transcript = await getLectureTranscript(lectureId);
    sendSuccess(res, result.unchanged ? 'This transcript is already saved.' : 'Transcript saved.', { transcript });
  } catch (error) {
    next(error);
  }
});

export default router;
