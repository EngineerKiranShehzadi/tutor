import { GraphQLError } from 'graphql';
import { GraphQLContext } from '../context';
import { AuthenticatedRequest } from '../../types';
import { AppError } from '../../middleware/errorHandler';
import {
  listCourseOutcomes,
  createCourseOutcome,
  updateCourseOutcome,
  setLectureOutcome,
  mapQuestionOutcome,
  unmapQuestionOutcome,
  outcomeQuestions,
  studentOutcomeProgress,
  facultyOutcomeSummary,
} from '../../services/learning-outcomes/learning-outcome.service';
// Resolve the request for require role.
function requireRole(ctx: GraphQLContext, role?: 'ADMIN' | 'STUDENT'): string {
  const user = (ctx.req as AuthenticatedRequest).user;
  if (!user) throw new GraphQLError('Unauthorized', { extensions: { code: 'UNAUTHENTICATED' } });
  if (role && user.role !== role) throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
  return user.id;
}
// Run the operation and translate errors for the caller.
async function wrap<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof AppError)
      throw new GraphQLError(e.message, {
        extensions: { code: e.statusCode === 404 ? 'NOT_FOUND' : 'BAD_REQUEST', status: e.statusCode },
      });
    throw e;
  }
}
export const learningOutcomeResolvers = {
  Query: {
    // Resolve the request for course learning outcomes.
    courseLearningOutcomes: (
      _: unknown,
      {
        courseId,
      }: {
        courseId: number;
      },
      ctx: GraphQLContext,
    ) =>
      wrap(async () => {
        requireRole(ctx);
        return listCourseOutcomes(courseId);
      }),
    // Return the signed-in user's outcome progress.
    myOutcomeProgress: (
      _: unknown,
      {
        courseId,
      }: {
        courseId: number;
      },
      ctx: GraphQLContext,
    ) => wrap(() => studentOutcomeProgress(requireRole(ctx, 'STUDENT'), courseId)),
    // Resolve the request for faculty outcome summary.
    facultyOutcomeSummary: (
      _: unknown,
      {
        courseId,
      }: {
        courseId: number;
      },
      ctx: GraphQLContext,
    ) =>
      wrap(async () => {
        requireRole(ctx, 'ADMIN');
        return facultyOutcomeSummary(courseId);
      }),
    // Resolve the request for learning outcome questions.
    learningOutcomeQuestions: (
      _: unknown,
      {
        courseId,
        limit,
      }: {
        courseId: number;
        limit?: number;
      },
      ctx: GraphQLContext,
    ) =>
      wrap(async () => {
        requireRole(ctx, 'ADMIN');
        return outcomeQuestions(courseId, limit);
      }),
  },
  Mutation: {
    // Create the learning outcome.
    createLearningOutcome: (
      _: unknown,
      {
        courseId,
        code,
        description,
      }: {
        courseId: number;
        code: string;
        description: string;
      },
      ctx: GraphQLContext,
    ) =>
      wrap(async () => {
        requireRole(ctx, 'ADMIN');
        return createCourseOutcome(courseId, code, description);
      }),
    // Update the learning outcome.
    updateLearningOutcome: (
      _: unknown,
      {
        id,
        description,
      }: {
        id: number;
        description: string;
      },
      ctx: GraphQLContext,
    ) =>
      wrap(async () => {
        requireRole(ctx, 'ADMIN');
        return updateCourseOutcome(id, description);
      }),
    // Set the lecture learning outcome.
    setLectureLearningOutcome: (
      _: unknown,
      {
        courseId,
        lectureId,
        outcomeId,
        selected,
      }: {
        courseId: number;
        lectureId: number;
        outcomeId: number;
        selected: boolean;
      },
      ctx: GraphQLContext,
    ) =>
      wrap(async () => {
        requireRole(ctx, 'ADMIN');
        return setLectureOutcome(courseId, lectureId, outcomeId, selected);
      }),
    // Map the practice question outcome.
    mapPracticeQuestionOutcome: (
      _: unknown,
      {
        courseId,
        questionId,
        outcomeId,
      }: {
        courseId: number;
        questionId: number;
        outcomeId: number;
      },
      ctx: GraphQLContext,
    ) =>
      wrap(async () => {
        requireRole(ctx, 'ADMIN');
        return mapQuestionOutcome(courseId, questionId, outcomeId);
      }),
    // Resolve the request for unmap practice question outcome.
    unmapPracticeQuestionOutcome: (
      _: unknown,
      {
        courseId,
        questionId,
      }: {
        courseId: number;
        questionId: number;
      },
      ctx: GraphQLContext,
    ) =>
      wrap(async () => {
        requireRole(ctx, 'ADMIN');
        return unmapQuestionOutcome(courseId, questionId);
      }),
  },
};
