'use client';

import { useEffect, useState } from 'react';
import { btnRow } from '@/components/admin/buttons';
import { transcriptApi, type TranscriptEntry } from '@/lib/api';

const PAGE_SIZE = 10;

function formatTimestamp(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60];
  if (hours) parts.unshift(hours);
  const time = parts.map(part => String(part).padStart(2, '0')).join(':');
  return ms % 1000 ? `${time}.${String(ms % 1000).padStart(3, '0')}` : time;
}

export function TranscriptContents({ lectureId }: { lectureId: number }) {
  const [searchInput, setSearchInput] = useState('');
  const [{ search, page }, setQuery] = useState({ search: '', page: 1 });
  const [result, setResult] = useState<{ items: TranscriptEntry[]; total: number }>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [openEntries, setOpenEntries] = useState<Set<number>>(new Set());

  useEffect(() => {
    const nextSearch = searchInput.trim();
    const timeout = setTimeout(() => {
      setQuery(current => nextSearch === current.search ? current : { search: nextSearch, page: 1 });
    }, 300);
    return () => clearTimeout(timeout);
  }, [searchInput]);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(false);
    transcriptApi.contents(lectureId, {
      limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE, search,
    }, controller.signal).then(({ data }) => {
      if (controller.signal.aborted) return;
      const lastPage = Math.max(1, Math.ceil(data.data.total / PAGE_SIZE));
      if (page > lastPage) setQuery({ search, page: lastPage });
      setResult(data.data);
    }).catch(() => {
      if (!controller.signal.aborted) setError(true);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [lectureId, page, search, retry]);

  const total = result?.total ?? 0;
  const pages = Math.ceil(total / PAGE_SIZE);

  return (
    <>
      <div className="flex flex-wrap items-baseline justify-between gap-3 mb-4">
        <h2 className="text-h3 font-semibold text-[var(--text)]">Transcript Contents</h2>
        {!loading && !error && total > 0 && (
          <span className="text-caption text-[var(--muted)] tabular-nums shrink-0">
            {total} {total === 1 ? 'timed entry' : 'timed entries'}{search ? ' matching' : ''}
          </span>
        )}
      </div>
      <div className="relative mb-4">
        <i className="fas fa-magnifying-glass absolute left-3.5 top-1/2 -translate-y-1/2 text-[13px] text-[var(--muted2)]" aria-hidden="true" />
        <input
          value={searchInput}
          maxLength={200}
          onChange={event => setSearchInput(event.target.value)}
          aria-label="Search this lecture's transcript"
          placeholder="Search this lecture's transcript"
          className="w-full rounded-control border border-[var(--border)] bg-[var(--card)] pl-10 pr-4 py-2.5 text-label text-[var(--text)] outline-none transition-colors focus:border-[var(--muted)] placeholder:text-[var(--muted2)]"
        />
      </div>
      {loading ? (
        <div role="status" aria-label="Loading transcript contents" className="space-y-3">
          {[1, 2, 3].map(i => <div key={i} className="h-16 rounded-control bg-[var(--surface)] animate-pulse" />)}
        </div>
      ) : error ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p role="alert" className="text-label text-red-700">Could not load transcript contents.</p>
          <button type="button" className={btnRow} onClick={() => setRetry(value => value + 1)}>Retry</button>
        </div>
      ) : !result?.items.length ? (
        <p className="py-10 text-center text-label text-[var(--muted)]">
          {search ? 'Nothing matches that search.' : 'No transcript has been uploaded yet.'}
        </p>
      ) : (
        <ul className="space-y-5">
          {result.items.map(entry => {
            const expanded = openEntries.has(entry.id);
            const expandable = entry.text.length > 220 || entry.text.split('\n', 4).length > 3;
            return (
              <li key={entry.id}>
                {entry.topic && <p className="text-caption text-[var(--muted)] mb-1">{entry.topic}</p>}
                <p className="text-label font-semibold text-[var(--text)] tabular-nums">
                  {formatTimestamp(entry.startMs)}{entry.endMs !== null && ` – ${formatTimestamp(entry.endMs)}`}
                </p>
                <p className={`text-label text-[var(--muted)] mt-1 leading-relaxed whitespace-pre-wrap break-words ${expandable && !expanded ? 'line-clamp-3' : ''}`}>
                  {entry.text}
                </p>
                {expandable && (
                  <button type="button" aria-expanded={expanded} onClick={() => setOpenEntries(previous => {
                    const next = new Set(previous);
                    if (next.has(entry.id)) next.delete(entry.id); else next.add(entry.id);
                    return next;
                  })} className="mt-1 text-caption font-semibold text-[var(--accent)] hover:underline">
                    {expanded ? 'Show less' : 'Show all'}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {!loading && !error && pages > 1 && (
        <div className="flex items-center justify-between gap-4 mt-5 pt-4 border-t border-[var(--border)]">
          <span className="text-caption text-[var(--muted)] tabular-nums">Page {page} of {pages}</span>
          <div className="flex gap-2">
            <button type="button" onClick={() => setQuery({ search, page: page - 1 })} disabled={page === 1} className={btnRow}>Previous</button>
            <button type="button" onClick={() => setQuery({ search, page: page + 1 })} disabled={page === pages} className={btnRow}>Next</button>
          </div>
        </div>
      )}
    </>
  );
}
