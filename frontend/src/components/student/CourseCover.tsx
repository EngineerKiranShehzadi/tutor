'use client';
import Image from 'next/image';
import { useState } from 'react';
import { BookOpen } from 'lucide-react';

export function CourseCover({ url }: { url: string | null }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);

  return (
    <div className="relative flex aspect-video items-center justify-center overflow-hidden border-b border-[var(--border)] bg-[var(--accent-soft)]">
      {url && url !== failedUrl ? (
        <Image
          src={url}
          alt=""
          fill
          unoptimized
          className="object-cover"
          onError={() => setFailedUrl(url)}
        />
      ) : (
        <BookOpen className="h-10 w-10 text-[var(--accent)]" strokeWidth={1.5} aria-hidden="true" />
      )}
    </div>
  );
}
