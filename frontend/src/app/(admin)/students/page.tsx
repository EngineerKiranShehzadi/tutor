'use client';
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
// Redirect to the current students page.
export default function Redirect() {
  const router = useRouter();
  useEffect(() => { router.replace('/admin/students'); }, [router]);
  return null;
}
