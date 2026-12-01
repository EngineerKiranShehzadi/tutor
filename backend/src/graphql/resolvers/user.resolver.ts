import { GraphQLError } from 'graphql';
import { GraphQLContext } from '../context';
import { AuthenticatedRequest } from '../../types';
import { AppError } from '../../middleware/errorHandler';
import { getAllUsers, deleteUser, updateUserRole, updateAdminProfile } from '../../services/accounts/user.service';
import { inviteAdmin, listAdminInvitations, revokeAdminInvitation } from '../../services/accounts/admin-invite.service';
import { logger } from '../../utils/logger';
import { REFRESH_COOKIE } from '../../utils/auth-cookies';

// Require the current account to have the admin role.
function requireAdmin(ctx: GraphQLContext) {
  const user = (ctx.req as AuthenticatedRequest).user;
  if (!user) throw new GraphQLError('Unauthorized', { extensions: { code: 'UNAUTHENTICATED' } });
  if (user.role !== 'ADMIN') throw new GraphQLError('Forbidden — admin only', { extensions: { code: 'FORBIDDEN' } });
  return user;
}

// Run the operation and translate errors for the caller.
function wrap(fn: () => Promise<unknown>) {
  return fn().catch((err: unknown) => {
    if (err instanceof AppError)
      throw new GraphQLError(err.message, { extensions: { code: 'BAD_REQUEST', status: err.statusCode } });
    throw err;
  });
}

export const userResolvers = {
  Query: {
    // Resolve the request for admin invitations.
    adminInvitations: (_: unknown, __: unknown, ctx: GraphQLContext) => {
      requireAdmin(ctx);
      return listAdminInvitations();
    },

    // Resolve the request for all users.
    allUsers: (
      _: unknown,
      args: { limit?: number | null; offset?: number | null; search?: string | null;
              role?: string | null; sort?: string | null },
      ctx: GraphQLContext
    ) =>
      wrap(async () => {
        const admin = requireAdmin(ctx);
        logger.info(`[GRAPHQL] allUsers(limit=${args.limit}, offset=${args.offset}) query by admin "${admin.email}"`);
        return getAllUsers(args);
      }),
  },

  Mutation: {
    // Delete the user.
    deleteUser: (_: unknown, { id }: { id: string }, ctx: GraphQLContext) =>
      wrap(async () => {
        const admin = requireAdmin(ctx);
        logger.info(`[GRAPHQL] deleteUser: admin "${admin.email}" → user id=${id}`);
        return deleteUser(id, admin.id);
      }),

    // Resolve the request for invite admin.
    inviteAdmin: (_: unknown, { email }: { email: string }, ctx: GraphQLContext) => {
      const admin = requireAdmin(ctx);
      logger.info(`[GRAPHQL] inviteAdmin: admin "${admin.email}" → ${email}`);
      return inviteAdmin(email, admin.id);
    },

    // Revoke the admin invitation.
    revokeAdminInvitation: (_: unknown, { id }: { id: number }, ctx: GraphQLContext) => {
      const admin = requireAdmin(ctx);
      logger.info(`[GRAPHQL] revokeAdminInvitation: admin "${admin.email}" → invitation #${id}`);
      return revokeAdminInvitation(id);
    },

    // Update the user role.
    updateUserRole: (_: unknown, { id, role }: { id: string; role: string }, ctx: GraphQLContext) =>
      wrap(async () => {
        const admin = requireAdmin(ctx);
        logger.info(`[GRAPHQL] updateUserRole: admin "${admin.email}" → user id=${id} role=${role}`);
        return updateUserRole(id, role, admin.id);
      }),

    // Update the admin profile.
    updateAdminProfile: (
      _: unknown,
      { name, currentPassword, newPassword }: { name?: string; currentPassword?: string; newPassword?: string },
      ctx: GraphQLContext
    ) =>
      wrap(async () => {
        const admin = requireAdmin(ctx);
        logger.info(`[GRAPHQL] updateAdminProfile: admin "${admin.email}"`);
        // A password change keeps this session (its refresh cookie) and ends the others.
        return updateAdminProfile(admin.id, name, currentPassword, newPassword, ctx.req.cookies?.[REFRESH_COOKIE]);
      }),
  },
};
