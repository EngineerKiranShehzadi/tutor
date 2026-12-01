import type { UserRole } from '@/types';

export const ROLE_PICKER_PATH = '/auth/choose-role';
export const ADMIN_LOGIN_PATH = '/admin/login';
export const STUDENT_LOGIN_PATH = '/login';
export const SIGNUP_PATH = '/signup';

// Build the home path for this operation.
export function homePathFor(role: UserRole) {
  return role === 'ADMIN' ? '/admin/dashboard' : '/courses';
}

// These legacy routes still render inside the admin layout.
const ADMIN_ROUTE_ROOTS = ['admin', 'dashboard', 'agents', 'questions', 'settings', 'students', 'users'];

// Build the login path for this operation.
export function loginPathFor(pathname: string) {
  const root = pathname.split('/')[1];
  return ADMIN_ROUTE_ROOTS.includes(root) ? ADMIN_LOGIN_PATH : STUDENT_LOGIN_PATH;
}
