import { GraphQLError } from 'graphql';
import { Request } from 'express';
import { AppError } from '../../middleware/errorHandler';
import * as AuthService from '../../services/accounts/auth.service';
import { GraphQLContext } from '../context';
import { logger } from '../../utils/logger';
import { ExpiringMap } from '../../utils/expiring-map';
import { REFRESH_COOKIE, REFRESH_COOKIE_OPTS, VERIFY_TICKET_COOKIE_OPTS, RESET_TICKET_COOKIE, RESET_TICKET_COOKIE_OPTS, CLEAR_COOKIE_OPTS } from '../../utils/auth-cookies';

// ── In-memory rate limiter (per mutation, per IP) ─────
// Entries expire with their window and the store is capped, so it cannot grow
// without bound as client IPs vary (A20).
export const rateLimitStore = new ExpiringMap<{ count: number }>(10_000);

// Check the rate limit.
const checkRateLimit = (req: Request, prefix: string, max: number, windowMs: number): void => {
  const ip = req.ip ?? req.socket?.remoteAddress ?? 'unknown';
  const key = `${prefix}:${ip}`;
  const entry = rateLimitStore.get(key);

  if (!entry) {
    rateLimitStore.set(key, { count: 1 }, windowMs);
    return;
  }
  if (entry.count >= max) {
    throw new GraphQLError('Too many requests. Please try again later.', {
      extensions: { code: 'RATE_LIMITED' },
    });
  }
  entry.count++;
};

// Convert the service error to a GraphQL error.
// ── Convert AppError → GraphQLError ──────────────────
const toGQL = (err: unknown): never => {
  if (err instanceof GraphQLError) throw err;
  if (err instanceof AppError) {
    throw new GraphQLError(err.message, {
      extensions: { code: 'BAD_REQUEST', statusCode: err.statusCode },
    });
  }
  throw new GraphQLError('Internal server error', {
    extensions: { code: 'INTERNAL_SERVER_ERROR' },
  });
};

// ── Input types ───────────────────────────────────────
interface RequestPasswordResetInput  { email: string }
interface ResendPasswordResetOtpInput { email: string }
interface VerifyOtpInput              { email: string; code: string }
interface ResetPasswordInput          { email: string; newPassword: string; confirmPassword: string }

interface SignupInput         { name: string; email: string; password: string }
interface ResendSignupOtpInput { email: string }
interface VerifySignupOtpInput { email: string; code: string }

// ── Resolvers ─────────────────────────────────────────
export const resolvers = {
  Query: {},

  Mutation: {
    // 2 req/min
    requestPasswordReset: async (
      _: unknown,
      { input }: { input: RequestPasswordResetInput },
      ctx: GraphQLContext
    ) => {
      const ip = ctx.req.ip ?? 'unknown';
      logger.info(`[GRAPHQL] requestPasswordReset: "${input.email}" from ${ip}`);
      checkRateLimit(ctx.req, 'rpr', 2, 60_000);
      await AuthService.requestPasswordReset(input.email).catch(toGQL);
      logger.info(`[GRAPHQL] ✅ requestPasswordReset: OTP issued for "${input.email}"`);
      return { success: true, message: 'If an account exists for that email, a code has been sent. It is valid for 5 minutes.' };
    },

    // 2 req/min
    resendPasswordResetOtp: async (
      _: unknown,
      { input }: { input: ResendPasswordResetOtpInput },
      ctx: GraphQLContext
    ) => {
      const ip = ctx.req.ip ?? 'unknown';
      logger.info(`[GRAPHQL] resendPasswordResetOtp: "${input.email}" from ${ip}`);
      checkRateLimit(ctx.req, 'rrpo', 2, 60_000);
      await AuthService.resendPasswordResetOtp(input.email).catch(toGQL);
      logger.info(`[GRAPHQL] ✅ resendPasswordResetOtp: new OTP issued for "${input.email}"`);
      return { success: true, message: 'If an account exists for that email, a new code has been sent.' };
    },

    // 3 req/min
    verifyOtp: async (
      _: unknown,
      { input }: { input: VerifyOtpInput },
      ctx: GraphQLContext
    ) => {
      const ip = ctx.req.ip ?? 'unknown';
      logger.info(`[GRAPHQL] verifyOtp: "${input.email}" from ${ip}`);
      checkRateLimit(ctx.req, 'vo', 3, 60_000);
      const ticket = await AuthService.verifyOtp(input.email, input.code).catch(toGQL);
      // Only this browser can complete the reset; the ticket never goes in the body.
      ctx.res.cookie(RESET_TICKET_COOKIE, ticket, RESET_TICKET_COOKIE_OPTS);
      logger.info(`[GRAPHQL] ✅ verifyOtp: OTP verified for "${input.email}"`);
      return { success: true, message: 'OTP verified successfully.' };
    },

    // 3 req/min
    resetPassword: async (
      _: unknown,
      { input }: { input: ResetPasswordInput },
      ctx: GraphQLContext
    ) => {
      const ip = ctx.req.ip ?? 'unknown';
      logger.info(`[GRAPHQL] resetPassword: "${input.email}" from ${ip}`);
      checkRateLimit(ctx.req, 'rp', 3, 60_000);
      await AuthService.resetPasswordWithOtp(
        input.email,
        input.newPassword,
        input.confirmPassword,
        ctx.req.cookies?.[RESET_TICKET_COOKIE]
      ).catch(toGQL);
      ctx.res.clearCookie(RESET_TICKET_COOKIE, CLEAR_COOKIE_OPTS);
      logger.info(`[GRAPHQL] ✅ resetPassword: password reset for "${input.email}"`);
      return { success: true, message: 'Password reset successfully.' };
    },

    // ── Signup OTP ──────────────────────────────────
    // 3 req/min
    signup: async (
      _: unknown,
      { input }: { input: SignupInput },
      ctx: GraphQLContext
    ) => {
      const ip = ctx.req.ip ?? 'unknown';
      logger.info(`[GRAPHQL] signup: "${input.email}" name="${input.name}" from ${ip}`);
      checkRateLimit(ctx.req, 'su', 3, 60_000);
      const { verificationTicket, ...result } =
        await AuthService.signupUser(input.name, input.email, input.password).catch(toGQL);
      ctx.res.cookie(AuthService.VERIFY_TICKET_COOKIE, verificationTicket, VERIFY_TICKET_COOKIE_OPTS);
      logger.info(`[GRAPHQL] ✅ signup: handled for "${input.email}"`);
      return result;
    },

    // 2 req/min
    resendSignupOtp: async (
      _: unknown,
      { input }: { input: ResendSignupOtpInput },
      ctx: GraphQLContext
    ) => {
      const ip = ctx.req.ip ?? 'unknown';
      logger.info(`[GRAPHQL] resendSignupOtp: "${input.email}" from ${ip}`);
      checkRateLimit(ctx.req, 'rsuo', 2, 60_000);
      await AuthService.resendSignupOtp(input.email, ctx.req.cookies?.[AuthService.VERIFY_TICKET_COOKIE]).catch(toGQL);
      logger.info(`[GRAPHQL] ✅ resendSignupOtp: new OTP sent to "${input.email}"`);
      return { success: true, message: 'If a pending signup exists for that email, a new code has been sent.' };
    },

    // 3 req/min
    verifySignupOtp: async (
      _: unknown,
      { input }: { input: VerifySignupOtpInput },
      ctx: GraphQLContext
    ) => {
      const ip = ctx.req.ip ?? 'unknown';
      logger.info(`[GRAPHQL] verifySignupOtp: "${input.email}" from ${ip}`);
      checkRateLimit(ctx.req, 'vsuo', 3, 60_000);
      const { accessToken, refreshToken, user } =
        await AuthService.verifySignupOtp(input.email, input.code, ctx.req.cookies?.[AuthService.VERIFY_TICKET_COOKIE]).catch(toGQL);
      ctx.res.cookie(REFRESH_COOKIE, refreshToken, REFRESH_COOKIE_OPTS);
      ctx.res.clearCookie(AuthService.VERIFY_TICKET_COOKIE, CLEAR_COOKIE_OPTS);
      logger.info(`[GRAPHQL] ✅ verifySignupOtp: "${input.email}" verified & logged in`);
      return { accessToken, user: { id: user.id, name: user.name, email: user.email, role: user.role } };
    },
  },
};
