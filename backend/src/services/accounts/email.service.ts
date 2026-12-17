import nodemailer from 'nodemailer';
import { env } from '../../config/env';
import { logger } from '../../utils/logger';
import { query } from '../../config/database';

const transporter = nodemailer.createTransport({
  host:   env.EMAIL.HOST,
  port:   env.EMAIL.PORT,
  secure: env.EMAIL.SECURE,
  auth: {
    user: env.EMAIL.USER,
    pass: env.EMAIL.PASSWORD,
  },
});

const FROM = `"${env.EMAIL.FROM_NAME}" <${env.EMAIL.USER}>`;
const EMAIL_FONT_FAMILY = "'Plus Jakarta Sans', 'Segoe UI', Arial, sans-serif";

// Build the email HTML value.
// ── SHARED EMAIL WRAPPER ───────────────────────────────
const emailHtml = (userName: string, heading: string, subtext: string, otp: string, note: string) => `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8"/>
  <style>
    body     { font-family: ${EMAIL_FONT_FAMILY}; background: #f0f4f8; margin: 0; padding: 0; }
    .wrapper { max-width: 520px; margin: 40px auto; border-radius: 16px; overflow: hidden;
               box-shadow: 0 8px 32px rgba(6,95,212,0.15); }
    .header  { background: #060d1f; padding: 28px 32px; text-align: center; }
    .logo-row { display: inline-flex; align-items: center; gap: 10px; }
    .logo-icon { display: inline-block; width: 40px; height: 40px; background: linear-gradient(135deg,#065fd4,#1a7fe8);
                 border-radius: 10px; text-align: center; line-height: 40px; font-size: 20px; }
    .logo-text { font-size: 22px; font-weight: 900; color: #ffffff; letter-spacing: -0.3px; }
    .logo-text span { color: #60a5fa; }
    .banner  { background: linear-gradient(135deg,#065fd4,#1a7fe8); padding: 18px 32px; text-align: center; }
    .banner p { color: rgba(255,255,255,0.9); margin: 0; font-size: 13px; font-weight: 600;
                letter-spacing: 0.5px; text-transform: uppercase; }
    .body    { background: #ffffff; padding: 36px 32px; color: #1e293b; }
    .body p  { line-height: 1.7; margin: 0 0 16px; font-size: 15px; }
    .otp-box { background: #eff6ff; border: 2px dashed #065fd4; border-radius: 14px;
               text-align: center; padding: 28px 16px; margin: 24px 0; }
    .otp-label { font-size: 11px; font-weight: 700; color: #065fd4; text-transform: uppercase;
                 letter-spacing: 1.5px; margin-bottom: 10px; }
    .otp-code { font-size: 46px; font-weight: 900; letter-spacing: 16px; color: #065fd4;
                font-variant-numeric: tabular-nums; }
    .expire-badge { display: inline-block; background: #fef3c7; border: 1px solid #fcd34d;
                    color: #92400e; font-size: 12px; font-weight: 700; border-radius: 20px;
                    padding: 4px 14px; margin-top: 10px; }
    .note    { font-size: 12px; color: #94a3b8; border-top: 1px solid #e2e8f0; padding-top: 16px; margin-top: 8px; }
    .footer  { background: #060d1f; padding: 18px 32px; text-align: center; }
    .footer p { font-size: 12px; color: #475569; margin: 0; }
    .footer span { color: #60a5fa; font-weight: 700; }
  </style>
</head>
<body>
  <div class="wrapper">
    <!-- Header: dark navy with logo -->
    <div class="header">
      <div class="logo-row">
        <div class="logo-icon">🤖</div>
        <div class="logo-text">AskAI<span>Tutor</span></div>
      </div>
    </div>
    <!-- Blue banner -->
    <div class="banner"><p>${heading}</p></div>
    <!-- Body -->
    <div class="body">
      <p>Hi <strong>${userName}</strong>,</p>
      <p>${subtext}</p>
      <div class="otp-box">
        <div class="otp-label">Your Verification Code</div>
        <div class="otp-code">${otp.split('').join(' ')}</div>
        <div class="expire-badge">⏱ Expires in 5 minutes</div>
      </div>
      <p class="note">${note}</p>
    </div>
    <!-- Footer: dark navy -->
    <div class="footer">
      <p>© ${new Date().getFullYear()} <span>AskAITutor</span> · Lecture-scoped AI Tutoring Platform</p>
    </div>
  </div>
</body>
</html>`;

// ── PLAIN MESSAGE WRAPPER ─────────────────────────────
// The same shell as the OTP mail without the code box, for messages that ask
// the reader to do something rather than to copy six digits.
const noticeHtml = (userName: string, heading: string, paragraphs: string[], note: string) =>
  emailHtml(userName, heading, paragraphs.join('</p><p>'), '', note)
    .replace(/<div class="otp-box">[\s\S]*?<\/div>\s*<\/div>/, '');

// Send the admin invite email.
// ── ADMIN INVITATION ──────────────────────────────────
export const sendAdminInviteEmail = async (
  to: string,
  invitedByName: string,
  validDays: number,
): Promise<void> => {
  const appUrl = env.FRONTEND_URL ?? '';
  await transporter.sendMail({
    from:    FROM,
    to,
    subject: 'You have been invited to administer AskAITutor',
    text:    `${invitedByName} invited you to administer AskAITutor. Create an account with this email address `
           + `(${to}) and you will have the admin role when you sign in. The invitation expires in ${validDays} days.`
           + (appUrl ? ` Sign up: ${appUrl}/signup` : ''),
    html: noticeHtml(
      // An invited person has no account yet, so there is no name to greet
      // them by. Their own address back at them reads like a mail merge that
      // failed.
      'there',
      'Invitation to administer',
      [
        `<strong>${invitedByName}</strong> has invited you to administer AskAITutor.`,
        `Create an account using this email address and you will have the admin role the first time you sign in. `
        + `You will still set your own password and verify your email as normal.`,
        appUrl ? `<a href="${appUrl}/signup" style="color:#065fd4;font-weight:600">Create your account</a>` : '',
      ].filter(Boolean),
      `This invitation expires in ${validDays} days. If you were not expecting it, you can ignore this email — `
      + `nothing has been created in your name.`,
    ),
  });
  logger.info(`Admin invitation email sent to ${to}`);
};

// Send the admin role granted email.
// ── ADMIN ROLE GRANTED ────────────────────────────────
export const sendAdminRoleGrantedEmail = async (
  to: string,
  userName: string,
  byName: string,
  username: string | null,
): Promise<void> => {
  const appUrl = env.FRONTEND_URL ?? '';
  const signInUrl = appUrl ? `${appUrl}/admin/login` : '';
  const credentials = username
    ? `Sign in with the username ${username} and your account password.`
    : 'Sign in with your admin username and password.';
  const resetNote = 'If you use Google sign-in, select Forgot password on the admin sign-in page to set a password.';
  await transporter.sendMail({
    from:    FROM,
    to,
    subject: 'You are now an administrator on AskAITutor',
    text:    `${byName} gave you the admin role on AskAITutor. You can manage courses, lectures and students. `
           + `${credentials} ${resetNote}`
           + (signInUrl ? ` ${signInUrl}` : ''),
    html: noticeHtml(
      userName,
      'You are now an administrator',
      [
        `<strong>${byName}</strong> gave you the admin role on AskAITutor.`,
        `You can now manage courses and lectures, upload teaching material, and see what students are asking.`,
        credentials,
        resetNote,
        signInUrl ? `<a href="${signInUrl}" style="color:#065fd4;font-weight:600">Sign in to the admin console</a>` : '',
      ].filter(Boolean),
      `If you were not expecting this, contact whoever runs your course — being made an administrator `
      + `gives access to every student's questions.`,
    ),
  });
  logger.info(`Admin role notice email sent to ${to}`);
};

/**
 * Tell someone their password changed.
 *
 * Every account system does this, and for one reason: it is the only warning
 * an account holder gets when somebody else changes it. The mail carries no
 * link to click and nothing to undo — a reset link in an unexpected message
 * is itself a way in. It says what happened and who to talk to.
 */
export const sendPasswordChangedEmail = async (to: string, userName: string): Promise<void> => {
  const when = new Date().toUTCString();
  await transporter.sendMail({
    from:    FROM,
    to,
    subject: 'Your AskAITutor password was changed',
    text:    `The password for your AskAITutor account was changed on ${when}. `
           + `Every other signed-in device was signed out. `
           + `If this was not you, contact whoever runs your course straight away.`,
    html: noticeHtml(
      userName,
      'Your password was changed',
      [
        `The password for your AskAITutor account was changed on <strong>${when}</strong>.`,
        `Every other device that was signed in has been signed out. The device used to make the change stays signed in.`,
      ],
      `If this was not you, contact whoever runs your course straight away: someone else may have access to this account.`,
    ),
  });
  logger.info(`Password change notice email sent to ${to}`);
};

// Send the password reset OTP.
// ── OTP EMAIL ─────────────────────────────────────────
export const sendPasswordResetOtp = async (
  to: string,
  userName: string,
  otp: string
): Promise<void> => {
  await transporter.sendMail({
    from:    FROM,
    to,
    subject: 'Password Reset OTP — AskAITutor',
    text:    `Your AskAITutor password reset OTP is: ${otp}. It expires in 5 minutes.`,
    html: emailHtml(
      userName,
      'Password Reset Request',
      'Use the OTP below to reset your AskAITutor password:',
      otp,
      "If you didn't request a password reset, you can safely ignore this email — your account is secure."
    ),
  });

  logger.info(`Password reset OTP email sent to ${to}`);
};

// Send the signup verification OTP.
// ── SIGNUP VERIFICATION OTP EMAIL ─────────────────────
export const sendSignupVerificationOtp = async (
  to: string,
  userName: string,
  otp: string
): Promise<void> => {
  await transporter.sendMail({
    from:    FROM,
    to,
    subject: 'Verify your AskAITutor account',
    text:    `Your AskAITutor email verification code is: ${otp}. It expires in 5 minutes.`,
    html: emailHtml(
      userName,
      'Email Verification',
      'Welcome! Use the code below to verify your email address and complete your registration:',
      otp,
      "If you didn't create an AskAITutor account, you can safely ignore this email."
    ),
  });

  logger.info(`Signup verification OTP email sent to ${to}`);
};

// ── "YOU ALREADY HAVE AN ACCOUNT" NOTICE ──────────────
// Sent instead of a verification code when someone starts a signup with an
// address that is already registered. The signup response is identical either
// way (so it cannot be used to probe which addresses exist); this email is how
// the real owner learns what happened.
export const sendAccountExistsNotice = async (to: string, userName: string): Promise<void> => {
  await transporter.sendMail({
    from:    FROM,
    to,
    subject: 'You already have an AskAITutor account',
    text:    `Hi ${userName}, someone tried to sign up for AskAITutor with this email address, but an account with it already exists. Log in to continue (if you never finished verifying, you will be sent a code), or use "Forgot password" to set a new password. If this was not you, you can ignore this email.`,
    html:    `<div style="font-family:${EMAIL_FONT_FAMILY};font-size:14px;color:#1e293b">
      <p>Hi ${userName.replace(/[<>&"]/g, '')},</p>
      <p>Someone tried to sign up for AskAITutor with this email address, but an account with it already exists.</p>
      <p>Log in to continue (if you never finished verifying, you will be sent a code), or use <b>Forgot password</b> to set a new password. If this was not you, you can ignore this email.</p>
    </div>`,
  });

  logger.info(`Account-exists notice sent to ${to}`);
};

// ── ADMIN ALERT EMAIL ─────────────────────────────────
// Recipients: ALERT_EMAILS if set, otherwise every ADMIN user. Callers must
// keep student data out of `lines`. Throws if nobody could be notified, so the
// caller does not record the alert as sent.
export const sendAdminAlertEmail = async (subject: string, lines: string[]): Promise<void> => {
  let to = env.OBSERVABILITY.ALERT_EMAILS;
  if (to.length === 0) {
    const { rows } = await query<{ email: string }>(`SELECT email FROM users WHERE role = 'ADMIN'`);
    to = rows.map(r => r.email);
  }
  if (to.length === 0) throw new Error('No alert recipients (set ALERT_EMAILS or create an ADMIN user)');

  const link = `${env.FRONTEND_URL}/admin/monitor`;
  await transporter.sendMail({
    from:    FROM,
    to,
    subject: `[AskAITutor] ${subject}`,
    text:    [...lines, '', `Monitor: ${link}`].join('\n'),
    html:    `<div style="font-family:${EMAIL_FONT_FAMILY};font-size:14px;color:#1e293b">${lines
      .map(l => `<p style="margin:0 0 8px">${l.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</p>`)
      .join('')}<p><a href="${link}">Open the monitor dashboard</a></p></div>`,
  });

  logger.info(`Admin alert email sent to ${to.length} recipient(s): ${subject}`);
};

// Verify the email transport.
// ── TRANSPORT VERIFY ──────────────────────────────────
export const verifyEmailTransport = async (): Promise<void> => {
  await transporter.verify();
  logger.info('Email transporter ready');
};
