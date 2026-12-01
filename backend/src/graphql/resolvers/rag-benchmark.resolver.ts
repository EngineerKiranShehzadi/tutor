import { GraphQLError } from 'graphql';
import type { GraphQLContext } from '../context';
import type { AuthenticatedRequest } from '../../types';
import { AppError } from '../../middleware/errorHandler';
import { listApprovedGoldenBenchmarks } from '../../services/evaluation/rag-benchmark-live.service';
import { importRagBenchmark, listRagBenchmarks } from '../../services/evaluation/rag-benchmark-report.service';
// Require the current user to be an admin.
function admin(ctx: GraphQLContext) {
  const user = (ctx.req as AuthenticatedRequest).user;
  if (!user) throw new GraphQLError('Unauthorized', { extensions: { code: 'UNAUTHENTICATED' } });
  if (user.role !== 'ADMIN') throw new GraphQLError('Forbidden', { extensions: { code: 'FORBIDDEN' } });
  return user.id;
}
// Resolve the request for guarded.
async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof AppError)
      throw new GraphQLError(e.message, {
        extensions: { code: e.statusCode === 409 ? 'CONFLICT' : 'BAD_REQUEST', status: e.statusCode },
      });
    throw e;
  }
}
export const ragBenchmarkResolvers = {
  Query: {
    approvedGoldenBenchmarks: (_: unknown, _args: unknown, ctx: GraphQLContext) =>
      guarded(async () => {
        admin(ctx);
        return listApprovedGoldenBenchmarks();
      }),
    // Resolve the request for RAG benchmark runs.
    ragBenchmarkRuns: (
      _: unknown,
      {
        limit,
      }: {
        limit?: number;
      },
      ctx: GraphQLContext,
    ) =>
      guarded(async () => {
        admin(ctx);
        return listRagBenchmarks(limit);
      }),
  },
  Mutation: {
    // Import the RAG benchmark.
    importRagBenchmark: (
      _: unknown,
      {
        label,
        goldJson,
        predictionsJson,
      }: {
        label: string;
        goldJson: string;
        predictionsJson: string;
      },
      ctx: GraphQLContext,
    ) => guarded(() => importRagBenchmark(admin(ctx), label, goldJson, predictionsJson)),
  },
};
