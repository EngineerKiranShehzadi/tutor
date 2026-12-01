import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { env } from '../config/env';

// Hash the password.
export const hashPassword = (plain: string): Promise<string> =>
  bcrypt.hash(plain, env.BCRYPT_SALT_ROUNDS);

// Compare the password.
export const comparePassword = (plain: string, hash: string): Promise<boolean> =>
  bcrypt.compare(plain, hash);

// Generate the reset token.
export const generateResetToken = (): string =>
  crypto.randomBytes(32).toString('hex');

// Hash the token.
export const hashToken = (token: string): string =>
  crypto.createHash('sha256').update(token).digest('hex');
