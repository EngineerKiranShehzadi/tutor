import { GraphQLError } from 'graphql';
import type { GraphQLContext } from '../context';
import type { AuthenticatedRequest } from '../../types';
import { AppError } from '../../middleware/errorHandler';
import {
  generateDraftCases,
  listGoldenCases,
  listGoldenCaseSummaries,
  listGoldenBenchmarkLectures,
  reviewGoldenCase,
  exportApprovedGold,
  createGoldenCase,
} from '../../services/evaluation/golden-case.service';
import { prepareGoldenBenchmark } from '../../services/evaluation/rag-benchmark-live.service';
type CasePageArgs = {
  datasetVersionId: number;
  status?: string;
  limit?: number;
  afterId?: number | null;
};
// Require an administrator before using the case bank.
function admin(ctx: GraphQLContext): string {
  const user = (ctx.req as AuthenticatedRequest).user;
  if (!user) throw new GraphQLError('Unauthorized', { extensions: { code: 'UNAUTHENTICATED' } });
  if (user.role !== 'ADMIN') throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
  return user.id;
}
// Return service errors with their GraphQL status.
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof AppError) {
      throw new GraphQLError(e.message, {
        extensions: {
          code: e.statusCode === 404 ? 'NOT_FOUND' : e.statusCode === 409 ? 'CONFLICT' : 'BAD_REQUEST',
          status: e.statusCode,
        },
      });
    }
    throw e;
  }
}
export const goldenCaseResolvers = {
  Query: {
    // Resolve the request for golden benchmark lectures.
    goldenBenchmarkLectures: (_: unknown, _args: unknown, ctx: GraphQLContext) =>
      guarded(async () => {
        admin(ctx);
        return listGoldenBenchmarkLectures();
      }),
    // Resolve the request for golden benchmark cases.
    goldenBenchmarkCases: (_: unknown, a: CasePageArgs, ctx: GraphQLContext) =>
      guarded(async () => {
        admin(ctx);
        return listGoldenCases(a.datasetVersionId, a.status, a.limit, a.afterId);
      }),
    // Return a compact page for the admin review list.
    goldenBenchmarkCasePage: (_: unknown, a: CasePageArgs, ctx: GraphQLContext) =>
      guarded(async () => {
        admin(ctx);
        return listGoldenCaseSummaries(a.datasetVersionId, a.status, a.limit, a.afterId);
      }),
    // Resolve the request for golden gold JSON.
    goldenGoldJson: (
      _: unknown,
      a: {
        datasetVersionId: number;
      },
      ctx: GraphQLContext,
    ) =>
      guarded(async () => {
        admin(ctx);
        return JSON.stringify(await exportApprovedGold(a.datasetVersionId), null, 2);
      }),
    // Resolve the request for prepare golden benchmark.
    prepareGoldenBenchmark: (
      _: unknown,
      a: {
        lectureId: number;
        datasetVersionId: number;
      },
      ctx: GraphQLContext,
    ) =>
      guarded(async () => {
        admin(ctx);
        return prepareGoldenBenchmark(a.lectureId, a.datasetVersionId);
      }),
  },
  Mutation: {
    // Generate the golden draft cases.
    generateGoldenDraftCases: (
      _: unknown,
      a: {
        lectureId: number;
        datasetVersionId: number;
      },
      ctx: GraphQLContext,
    ) =>
      guarded(async () => {
        admin(ctx);
        return generateDraftCases(a.lectureId, a.datasetVersionId);
      }),
    // Review the golden case.
    reviewGoldenCase: (
      _: unknown,
      a: {
        id: number;
        status: string;
        question?: string;
        category?: string;
        answerable?: boolean;
        expectedChunkIds?: number[];
      },
      ctx: GraphQLContext,
    ) =>
      guarded(() =>
        reviewGoldenCase(admin(ctx), a.id, {
          status: a.status,
          question: a.question,
          category: a.category,
          answerable: a.answerable,
          expectedChunkIds: a.expectedChunkIds,
        }),
      ),
    // Create the golden case.
    createGoldenCase: (
      _: unknown,
      a: {
        lectureId: number;
        datasetVersionId: number;
        question: string;
        category: string;
        answerable: boolean;
        expectedChunkIds?: number[] | null;
        expectedAnswer?: string | null;
      },
      ctx: GraphQLContext,
    ) =>
      guarded(() =>
        createGoldenCase(admin(ctx), {
          lectureId: a.lectureId,
          datasetVersionId: a.datasetVersionId,
          question: a.question,
          category: a.category,
          answerable: a.answerable,
          expectedChunkIds: a.expectedChunkIds ?? [],
          expectedAnswer: a.expectedAnswer,
        }),
      ),
  },
};
