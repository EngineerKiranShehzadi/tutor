import { GraphQLError } from 'graphql';
import { GraphQLContext } from '../context';
import { AuthenticatedRequest } from '../../types';
import { AppError } from '../../middleware/errorHandler';
import {
  getMisconceptions,
  createMisconception,
  setDistractorMisconception,
  getDistractorReview,
  myMisconceptionEvidence,
  myOutcomeTimeline,
} from '../../services/tutoring/misconception.service';
// Read the authenticated account for this request.
function actor(ctx: GraphQLContext, role: 'STUDENT' | 'ADMIN'): string {
  const u = (ctx.req as AuthenticatedRequest).user;
  if (!u) throw new GraphQLError('Unauthorized', { extensions: { code: 'UNAUTHENTICATED' } });
  if (u.role !== role) throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
  return u.id;
}
// Run the operation with its error handling.
async function safe<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof AppError)
      throw new GraphQLError(e.message, { extensions: { code: 'BAD_REQUEST', status: e.statusCode } });
    throw e;
  }
}
export const misconceptionResolvers = {
  Query: {
    // Resolve the request for course misconceptions.
    courseMisconceptions: (
      _: unknown,
      {
        courseId,
      }: {
        courseId: number;
      },
      ctx: GraphQLContext,
    ) =>
      safe(async () => {
        actor(ctx, 'ADMIN');
        return getMisconceptions(courseId);
      }),
    // Resolve the request for misconception question review.
    misconceptionQuestionReview: (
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
      safe(async () => {
        actor(ctx, 'ADMIN');
        return getDistractorReview(courseId, limit);
      }),
    // Return the signed-in user's misconception evidence.
    myMisconceptionEvidence: (
      _: unknown,
      {
        courseId,
      }: {
        courseId: number;
      },
      ctx: GraphQLContext,
    ) => safe(() => myMisconceptionEvidence(actor(ctx, 'STUDENT'), courseId)),
    // Return the signed-in user's outcome timeline.
    myOutcomeTimeline: (
      _: unknown,
      {
        courseId,
      }: {
        courseId: number;
      },
      ctx: GraphQLContext,
    ) => safe(() => myOutcomeTimeline(actor(ctx, 'STUDENT'), courseId)),
  },
  Mutation: {
    // Create the misconception.
    createMisconception: (
      _: unknown,
      {
        courseId,
        outcomeId,
        code,
        description,
      }: {
        courseId: number;
        outcomeId: number;
        code: string;
        description: string;
      },
      ctx: GraphQLContext,
    ) =>
      safe(async () => {
        actor(ctx, 'ADMIN');
        return createMisconception(courseId, outcomeId, code, description);
      }),
    // Set the distractor misconception.
    setDistractorMisconception: (
      _: unknown,
      {
        courseId,
        questionId,
        optionIndex,
        misconceptionId,
      }: {
        courseId: number;
        questionId: number;
        optionIndex: number;
        misconceptionId: number | null;
      },
      ctx: GraphQLContext,
    ) =>
      safe(async () => {
        actor(ctx, 'ADMIN');
        return setDistractorMisconception(courseId, questionId, optionIndex, misconceptionId);
      }),
  },
};
