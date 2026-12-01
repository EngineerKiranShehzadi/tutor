'use client';
import { useCallback, useState } from 'react';
import { authApi } from '@/lib/api';
import { AxiosError } from 'axios';

// Provide resend login OTP for the calling component.
export const useResendLoginOtp = () => {
  const [isLoading, setLoading] = useState(false);

  // Resend the OTP.
  const resendOtp = useCallback(async (email: string): Promise<number> => {
    setLoading(true);
    try {
      const { data } = await authApi.resendLoginOtp(email);
      return data.data.verificationExpiresInSeconds as number;
    } finally {
      setLoading(false);
    }
  }, []);

  // Read the error message.
  const getErrorMessage = (error: unknown): string => {
    const err = error as AxiosError<{ message: string }>;
    return err?.response?.data?.message ?? err?.message ?? 'Failed to resend code.';
  };

  return { resendOtp, isLoading, getErrorMessage };
};
