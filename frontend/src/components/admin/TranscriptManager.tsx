'use client';

import { useEffect, useRef, useState } from 'react';
import { btnPrimary, btnRow, btnSecondary } from '@/components/admin/buttons';
import { transcriptApi, type LectureTranscript } from '@/lib/api';

const extensions = ['.txt', '.srt', '.vtt'];
const fileError = (error: unknown, fallback: string) =>
  (error as { response?: { data?: { message?: string } } })?.response?.data?.message ?? fallback;

export function TranscriptManager({ lectureId, onChanged }: { lectureId: number; onChanged: () => void }) {
  const picker = useRef<HTMLInputElement>(null);
  // Only a successful lookup can establish that this lecture has no transcript.
  const [transcript, setTranscript] = useState<LectureTranscript | null>();
  const [retry, setRetry] = useState(0);
  const [editing, setEditing] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    setError('');
    transcriptApi.get(lectureId, controller.signal).then(response => {
      if (!controller.signal.aborted) setTranscript(response.data.data.transcript);
    }).catch(err => {
      if (!controller.signal.aborted) setError(fileError(err, 'Could not load the transcript.'));
    });
    return () => controller.abort();
  }, [lectureId, retry]);

  const selectFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files?.[0];
    event.target.value = '';
    if (!selected) return;
    if (!selected.size || selected.size >= 4_000_000 || !extensions.some(ext => selected.name.toLowerCase().endsWith(ext))) {
      setFile(null);
      setError('Choose a non-empty TXT, SRT or VTT transcript smaller than 4 MB.');
      return;
    }
    setError('');
    setFile(selected);
  };

  const save = async () => {
    if (!file || saving) return;
    setSaving(true);
    setError('');
    try {
      const { data } = await transcriptApi.save(lectureId, file);
      setTranscript(data.data.transcript);
      setNotice(data.message);
      setFile(null);
      setEditing(false);
      onChanged();
    } catch (err) {
      setError(fileError(err, 'Could not save the transcript. Try again.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="mt-5 rounded-card border border-[var(--border)] bg-[var(--card)] p-6" data-testid="transcript-manager">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-h3 font-semibold text-[var(--text)]">Lecture Transcript</h2>
          {transcript ? (
            <p className="mt-2 break-words text-label text-[var(--text)]">
              {transcript.filename} · {transcript.cueCount.toLocaleString()} {transcript.cueCount === 1 ? 'timed entry' : 'timed entries'}
            </p>
          ) : transcript === null ? (
            <p className="mt-2 text-label text-[var(--muted)]">No transcript has been uploaded yet.</p>
          ) : !error && (
            <p role="status" className="mt-2 text-caption text-[var(--muted)]">Loading transcript…</p>
          )}
        </div>
        {transcript !== undefined ? (
          <button type="button" className={btnRow} aria-expanded={editing} disabled={saving}
            onClick={() => { setEditing(!editing); setError(''); setNotice(''); setFile(null); }}>
            {editing ? 'Cancel' : transcript ? 'Update Transcript' : 'Add Transcript'}
          </button>
        ) : error && (
          <button type="button" className={btnRow} onClick={() => setRetry(value => value + 1)}>Retry</button>
        )}
      </div>
      {editing && (
        <div className="mt-4 space-y-3 border-t border-[var(--border)] pt-4">
          <p className="text-caption text-[var(--muted)] leading-relaxed">
            Choose a timestamped TXT file (e.g. <code>[00:04] Introduction</code>), SRT or VTT under 4 MB.
            The tutor uses this transcript for questions about a paused video. To include it in general lecture searches, also upload it under Teaching Material.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <input ref={picker} type="file" accept={extensions.join(',')} className="hidden"
              onChange={selectFile} data-testid="transcript-file-input" />
            <button type="button" className={btnSecondary} disabled={saving} onClick={() => picker.current?.click()}>
              Choose Transcript File
            </button>
            {file && <span className="text-label text-[var(--text)] break-all">{file.name}</span>}
          </div>
          {file && (
            <>
              {transcript && <p className="text-caption text-[var(--text)]">This file will replace the current transcript.</p>}
              <button type="button" className={btnPrimary} disabled={saving} onClick={() => void save()}>
                {saving ? 'Saving…' : transcript ? 'Replace Transcript' : 'Upload Transcript'}
              </button>
            </>
          )}
        </div>
      )}
      {notice && <p role="status" className="mt-3 text-label text-[var(--accent)]">{notice}</p>}
      {error && <p role="alert" className="mt-3 text-label text-red-700">{error}</p>}
    </section>
  );
}
