import { Router } from 'express';
import { protect, requireRole } from '../middleware/auth.middleware';
import { AppError } from '../middleware/errorHandler';
import { getUsersExport } from '../services/accounts/user.service';
import { getRecentQuestionsExport, getRegisteredStudentsExport } from '../services/analytics/analytics.service';
import { sendSuccess } from '../utils/response';

const router = Router();
router.use(protect, requireRole('ADMIN'));

function optionalText(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === 'string') return value;
  throw new AppError('Invalid export filter.', 400);
}

function optionalId(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < -2_147_483_648 || value > 2_147_483_647) {
    throw new AppError('Invalid export filter ID.', 400);
  }
  return value;
}

// Keep searches containing student names or emails out of request URLs.
router.post('/questions', async (req, res, next) => {
  try {
    const rows = await getRecentQuestionsExport({
      search: optionalText(req.body?.search),
      lectureId: optionalId(req.body?.lectureId),
      courseId: optionalId(req.body?.courseId),
    });
    res.setHeader('Cache-Control', 'no-store');
    sendSuccess(res, 'Questions export', rows);
  } catch (error) {
    next(error);
  }
});

router.post('/students', async (req, res, next) => {
  try {
    const rows = await getRegisteredStudentsExport({
      search: optionalText(req.body?.search),
      status: optionalText(req.body?.status),
    });
    res.setHeader('Cache-Control', 'no-store');
    sendSuccess(res, 'Students export', rows);
  } catch (error) {
    next(error);
  }
});

router.post('/users', async (req, res, next) => {
  try {
    const rows = await getUsersExport({
      search: optionalText(req.body?.search),
      role: optionalText(req.body?.role),
      sort: optionalText(req.body?.sort),
    });
    res.setHeader('Cache-Control', 'no-store');
    sendSuccess(res, 'Users export', rows);
  } catch (error) {
    next(error);
  }
});

export default router;
