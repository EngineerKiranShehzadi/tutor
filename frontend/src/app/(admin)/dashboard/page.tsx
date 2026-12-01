'use client';
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
// Redirect to the current dashboard page.
export default function Redirect() {
  const router = useRouter();
  useEffect(() => { router.replace('/admin/dashboard'); }, [router]);
  return null;
}
