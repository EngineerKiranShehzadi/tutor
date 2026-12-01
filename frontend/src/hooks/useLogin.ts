'use client';
import { useCallback } from 'react';
import { LoginResult } from '@/types';
import { authApi } from '@/lib/api';

// Provide login for the calling component.
export const useLogin = (admin = false) => {
  // Sign in the account using the supplied credentials.
  const login = useCallback(async (identifier: string, password: string): Promise<LoginResult> => {
    const { data } = await (admin
      ? authApi.adminLogin({ username: identifier, password })
      : authApi.login({ email: identifier, password }));
    return data.data as LoginResult;
  }, [admin]);

  return { login };
};
