import Link from 'next/link';
import { AuthCard } from '@/components/auth/AuthCard';
import { ADMIN_LOGIN_PATH, ROLE_PICKER_PATH, SIGNUP_PATH, STUDENT_LOGIN_PATH } from '@/lib/login-path';

const choiceClass = 'flex items-center justify-between gap-4 rounded-control border border-[var(--border)] p-4 text-[var(--text)] transition-colors hover:border-[var(--accent)] hover:bg-[var(--surface)]';
const backClass = 'inline-flex items-center gap-2 text-caption font-medium text-[var(--accent)] hover:underline mb-6';

// Render the choose role page.
export default function ChooseRolePage({ searchParams }: { searchParams: { role?: string } }) {
  if (searchParams.role === 'student') {
    return (
      <AuthCard>
        <Link href={ROLE_PICKER_PATH} className={backClass}>
          <i className="fas fa-arrow-left" aria-hidden="true" /> Change account type
        </Link>
        <h1 className="text-h1 font-semibold text-[var(--text)] mb-6">Student access</h1>
        <div className="grid gap-3">
          <Link href={STUDENT_LOGIN_PATH} className={choiceClass}>
            <span>
              <span className="block text-label font-semibold">Sign in</span>
              <span className="block text-caption text-[var(--muted)] mt-1">Use your existing account.</span>
            </span>
            <i className="fas fa-arrow-right" aria-hidden="true" />
          </Link>
          <Link href={SIGNUP_PATH} className={choiceClass}>
            <span>
              <span className="block text-label font-semibold">Create account</span>
              <span className="block text-caption text-[var(--muted)] mt-1">Register to start learning.</span>
            </span>
            <i className="fas fa-arrow-right" aria-hidden="true" />
          </Link>
        </div>
      </AuthCard>
    );
  }

  return (
    <AuthCard>
      <Link href="/" className={backClass}>
        <i className="fas fa-arrow-left" aria-hidden="true" /> Home
      </Link>
      <h1 className="text-h1 font-semibold text-[var(--text)] mb-6">Choose your account type</h1>
      <div className="grid gap-3">
        <Link href={`${ROLE_PICKER_PATH}?role=student`} className={choiceClass}>
          <i className="fas fa-graduation-cap text-lg text-[var(--accent)] w-6 text-center" aria-hidden="true" />
          <span className="flex-1">
            <span className="block text-label font-semibold">Student</span>
            <span className="block text-caption text-[var(--muted)] mt-1">Access lectures, AI tutoring, and practice quizzes.</span>
          </span>
          <i className="fas fa-arrow-right" aria-hidden="true" />
        </Link>
        <Link href={ADMIN_LOGIN_PATH} className={choiceClass}>
          <i className="fas fa-shield-halved text-lg text-[var(--accent)] w-6 text-center" aria-hidden="true" />
          <span className="flex-1">
            <span className="block text-label font-semibold">Admin</span>
            <span className="block text-caption text-[var(--muted)] mt-1">Sign in with your admin username. New admins join by invitation.</span>
          </span>
          <i className="fas fa-arrow-right" aria-hidden="true" />
        </Link>
      </div>
    </AuthCard>
  );
}
