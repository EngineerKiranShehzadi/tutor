import { GraphQLError } from 'graphql';
import { GraphQLContext } from '../context';
import { AuthenticatedRequest } from '../../types';
import {
  getAnalyticsSummary,
  getQuestionsPerLecture,
  getRecentQuestions,
  getRecentQuestionsPage,
  getLectureStatusList,
  getRegisteredStudents,
  getLectureChunks,
  getLectureAgentDetails,
  getStudentJourney,
  getContentGaps,
  getMyStats,
  getMyRecentQuestions,
} from '../../services/analytics/analytics.service';
import { logger } from '../../utils/logger';
import { getAnswerFeedbackCounts } from '../../services/chat/answer-feedback.service';

// Require the current account to have the admin role.
function requireAdmin(ctx: GraphQLContext) {
  const user = (ctx.req as AuthenticatedRequest).user;
  if (!user) throw new GraphQLError('Unauthorized', { extensions: { code: 'UNAUTHENTICATED' } });
  if (user.role !== 'ADMIN') {
    logger.warn(`[ANALYTICS] Forbidden: ${user.role} "${user.email}" tried analytics`);
    throw new GraphQLError('Forbidden — admin only', { extensions: { code: 'FORBIDDEN' } });
  }
}

export const analyticsResolvers = {
  Query: {
    answerFeedbackCounts: (_: unknown, { lectureId }: { lectureId?: number | null }, ctx: GraphQLContext) => {
      requireAdmin(ctx);
      return getAnswerFeedbackCounts(lectureId);
    },

    // Return the signed-in user's stats.
    myStats: (_: unknown, __: unknown, ctx: GraphQLContext) => {
      const user = (ctx.req as AuthenticatedRequest).user;
      if (!user) throw new GraphQLError('Unauthorized', { extensions: { code: 'UNAUTHENTICATED' } });
      logger.info(`[GRAPHQL] myStats query by "${user.email}"`);
      return getMyStats(user.id);
    },

    // The student's own questions. The id comes from the verified token, never
    // from an argument, so there is no way to ask for someone else's.
    myRecentQuestions: (
      _: unknown,
      args: { limit?: number | null; offset?: number | null },
      ctx: GraphQLContext
    ) => {
      const user = (ctx.req as AuthenticatedRequest).user;
      if (!user) throw new GraphQLError('Unauthorized', { extensions: { code: 'UNAUTHENTICATED' } });
      logger.info(`[GRAPHQL] myRecentQuestions(limit=${args.limit ?? 'default'}, offset=${args.offset ?? 0}) by "${user.email}"`);
      return getMyRecentQuestions(user.id, args);
    },

    // Resolve the request for analytics summary.
    analyticsSummary: (_: unknown, __: unknown, ctx: GraphQLContext) => {
      requireAdmin(ctx);
      const user = (ctx.req as AuthenticatedRequest).user;
      logger.info(`[GRAPHQL] analyticsSummary query by admin "${user?.email}"`);
      return getAnalyticsSummary();
    },

    // Resolve the request for questions per lecture.
    questionsPerLecture: (_: unknown, __: unknown, ctx: GraphQLContext) => {
      requireAdmin(ctx);
      const user = (ctx.req as AuthenticatedRequest).user;
      logger.info(`[GRAPHQL] questionsPerLecture query by admin "${user?.email}"`);
      return getQuestionsPerLecture();
    },

    // Resolve the request for recent questions.
    recentQuestions: (_: unknown, { limit }: { limit?: number | null }, ctx: GraphQLContext) => {
      requireAdmin(ctx);
      const user = (ctx.req as AuthenticatedRequest).user;
      logger.info(`[GRAPHQL] recentQuestions(limit=${limit ?? 'default'}) query by admin "${user?.email}"`);
      return getRecentQuestions(limit);
    },

    // Resolve the request for recent questions page.
    recentQuestionsPage: (
      _: unknown,
      args: { limit: number; offset: number; search?: string | null; lectureId?: number | null; courseId?: number | null },
      ctx: GraphQLContext
    ) => {
      requireAdmin(ctx);
      const user = (ctx.req as AuthenticatedRequest).user;
      logger.info(`[GRAPHQL] recentQuestionsPage(limit=${args.limit}, offset=${args.offset}) query by admin "${user?.email}"`);
      return getRecentQuestionsPage(args);
    },

    // Resolve the request for lecture status list.
    lectureStatusList: (_: unknown, __: unknown, ctx: GraphQLContext) => {
      requireAdmin(ctx);
      const user = (ctx.req as AuthenticatedRequest).user;
      logger.info(`[GRAPHQL] lectureStatusList query by admin "${user?.email}"`);
      return getLectureStatusList();
    },

    // Resolve the request for registered students.
    registeredStudents: (
      _: unknown,
      args: { limit?: number | null; offset?: number | null; search?: string | null; status?: string | null },
      ctx: GraphQLContext
    ) => {
      requireAdmin(ctx);
      const user = (ctx.req as AuthenticatedRequest).user;
      logger.info(`[GRAPHQL] registeredStudents(limit=${args.limit}, offset=${args.offset}) query by admin "${user?.email}"`);
      return getRegisteredStudents(args);
    },

    // Resolve the request for lecture chunks.
    lectureChunks: (
      _: unknown,
      { lectureId, ...page }: { lectureId: number; limit?: number | null; offset?: number | null; search?: string | null },
      ctx: GraphQLContext
    ) => {
      requireAdmin(ctx);
      const user = (ctx.req as AuthenticatedRequest).user;
      logger.info(`[GRAPHQL] lectureChunks query for lecture #${lectureId} (limit=${page.limit}, offset=${page.offset}) by admin "${user?.email}"`);
      return getLectureChunks(lectureId, page);
    },

    // Resolve the request for lecture agent details.
    lectureAgentDetails: (_: unknown, __: unknown, ctx: GraphQLContext) => {
      requireAdmin(ctx);
      const user = (ctx.req as AuthenticatedRequest).user;
      logger.info(`[GRAPHQL] lectureAgentDetails query by admin "${user?.email}"`);
      return getLectureAgentDetails();
    },

    // Resolve the request for student journey.
    studentJourney: (
      _: unknown,
      { id, ...page }: { id: string; limit?: number | null; offset?: number | null },
      ctx: GraphQLContext
    ) => {
      requireAdmin(ctx);
      const user = (ctx.req as AuthenticatedRequest).user;
      logger.info(`[GRAPHQL] studentJourney for student #${id} by admin "${user?.email}"`);
      return getStudentJourney(id, page);
    },

    // Resolve the request for content gaps.
    contentGaps: (_: unknown, { days, courseId }: { days?: number; courseId?: number }, ctx: GraphQLContext) => {
      requireAdmin(ctx);
      const user = (ctx.req as AuthenticatedRequest).user;
      logger.info(`[GRAPHQL] contentGaps query by admin "${user?.email}" (days=${days ?? 'default'}, course=${courseId ?? 'all'})`);
      return getContentGaps({ days, courseId });
    },
  },
};
