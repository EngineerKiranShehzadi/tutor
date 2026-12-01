import { GraphQLError } from 'graphql';
import { GraphQLContext } from '../context';
import { AuthenticatedRequest } from '../../types';
import { AppError } from '../../middleware/errorHandler';
import {
  createPracticeQuiz,
  retakePracticeQuiz,
  loadPracticeQuiz,
  submitPracticeQuiz,
  myPracticeQuizzes,
  myPracticeProgress,
} from '../../services/quizzes/practice-quiz.service';
// Resolve the request for student ID.
function studentId(ctx: GraphQLContext): string {
  const user = (ctx.req as AuthenticatedRequest).user;
  if (!user) throw new GraphQLError('Unauthorized', { extensions: { code: 'UNAUTHENTICATED' } });
  if (user.role !== 'STUDENT') throw new GraphQLError('Students only', { extensions: { code: 'FORBIDDEN' } });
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
export const practiceQuizResolvers = {
  Query: {
    // Return the signed-in user's practice quiz.
    myPracticeQuiz: (
      _: unknown,
      {
        id,
      }: {
        id: number;
      },
      ctx: GraphQLContext,
    ) => wrap(() => loadPracticeQuiz(studentId(ctx), id)),
    // Return the signed-in user's practice quizzes.
    myPracticeQuizzes: (
      _: unknown,
      {
        courseId,
      }: {
        courseId?: number | null;
      },
      ctx: GraphQLContext,
    ) => wrap(() => myPracticeQuizzes(studentId(ctx), courseId)),
    // Return the signed-in user's practice progress.
    myPracticeProgress: (
      _: unknown,
      {
        courseId,
      }: {
        courseId?: number | null;
      },
      ctx: GraphQLContext,
    ) => wrap(() => myPracticeProgress(studentId(ctx), courseId)),
  },
  Mutation: {
    // Create the practice quiz.
    createPracticeQuiz: (
      _: unknown,
      {
        courseId,
        lectureIds,
      }: {
        courseId: number;
        lectureIds: number[];
      },
      ctx: GraphQLContext,
    ) => wrap(() => createPracticeQuiz(studentId(ctx), courseId, lectureIds)),
    // Resolve the request for retake practice quiz.
    retakePracticeQuiz: (
      _: unknown,
      {
        id,
      }: {
        id: number;
      },
      ctx: GraphQLContext,
    ) => wrap(() => retakePracticeQuiz(studentId(ctx), id)),
    // Submit the practice quiz.
    submitPracticeQuiz: (
      _: unknown,
      {
        id,
        answers,
      }: {
        id: number;
        answers: {
          questionId: number;
          selectedIndex: number;
        }[];
      },
      ctx: GraphQLContext,
    ) => wrap(() => submitPracticeQuiz(studentId(ctx), id, answers)),
  },
};
