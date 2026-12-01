'use client';

import { useEffect, useRef, useState } from 'react';
import { transcriptApi, type LectureTranscript } from '@/lib/api';

const extensions = ['.txt', '.srt', '.vtt'];
const fileError = (error: unknown, fallback: string) =>
  (error as { response?: { data?: { message?: string } } })?.response?.data?.message ?? fallback;

export function TranscriptManager({ lectureId, onChanged }: { lectureId: number; onChanged: () => void }) {
  const picker = useRef<HTMLInputElement>(null);
  const [transcript, setTranscript] = useState<LectureTranscript | null>(null);
  const [draft, setDraft] = useState<{ file: File | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingFile, setSavingFile] = useState<File | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const file = draft?.file ?? null;

  useEffect(() => {
    const controller = new AbortController();
    transcriptApi.get(lectureId, controller.signal).then(response => {
      if (!controller.signal.aborted) setTranscript(response.data.data.transcript);
    }).catch(err => {
      if (!controller.signal.aborted) setError(fileError(err, 'Could not load the transcript.'));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [lectureId]);

  const changeDraft = (next: typeof draft) => {
    setDraft(next);
    setError('');
    setNotice('');
  };

  const selectFile = (event: React.ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files?.[0];
    event.target.value = '';
    if (!selected) return;
    if (!selected.size || !extensions.some(extension => selected.name.toLowerCase().endsWith(extension))) {
      changeDraft({ file: null });
      setError('Choose a non-empty timestamped TXT, SRT or VTT file.');
      return;
    }
    changeDraft({ file: selected });
  };

  const save = async () => {
    if (!file || savingFile) return;
    setSavingFile(file);
    setError('');
    setNotice('');
    try {
      const response = await transcriptApi.save(lectureId, file);
      setTranscript(response.data.data.transcript);
      setNotice(response.data.message);
      setDraft(current => current?.file === file ? null : current);
      onChanged();
    } catch (err) {
      setError(`Could not save ${file.name}. ${fileError(err, 'Try again.')}`);
    } finally {
      setSavingFile(null);
    }
  };

  return (
    <section className="mt-5 rounded-card border border-[var(--border)] bg-[var(--card)]" data-testid="transcript-manager">
      <div className="flex items-center justify-between gap-3 px-6 pt-6 pb-1">
        <h2 className="text-h3 font-semibold text-[var(--text)]">Lecture Transcript</h2>
        {draft && (
          <button type="button" onClick={() => changeDraft(null)}
            className="text-caption text-[var(--muted)] hover:text-[var(--text)]">
            {savingFile ? 'Close' : 'Cancel Update'}
          </button>
        )}
      </div>
      <div className="p-6 flex flex-col gap-5">
        {transcript && (
          <p className="text-label text-[var(--text)] break-words">{transcript.filename} · {transcript.cueCount.toLocaleString()} timed entries</p>
        )}
        {transcript && !transcript.matchesVideo && (
          <p className="text-caption text-[var(--muted)]">Upload the transcript for this lecture’s current video to use timestamp matching.</p>
        )}
        {!draft && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={loading}
              aria-expanded={false}
              onClick={() => changeDraft({ file: null })}
              className="rounded-control bg-[var(--accent)] px-4 py-2 text-caption font-semibold text-white hover:bg-[var(--accent-deep)] disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
            >
              {transcript ? 'Update Transcript' : 'Add Transcript'}
            </button>
          </div>
        )}
        {notice && (
          <div role="status" className="flex items-start gap-2.5 bg-[var(--surface)] border border-[var(--border)] rounded-control px-4 py-3 text-label text-[var(--accent)]">
            <i aria-hidden="true" className="fas fa-circle-check mt-0.5 shrink-0" /> {notice}
          </div>
        )}
        {error && (
          <div role="alert" className="flex items-start gap-2.5 bg-red-50 border border-red-200 rounded-control px-4 py-3 text-label text-red-700">
            <i aria-hidden="true" className="fas fa-circle-exclamation mt-0.5 shrink-0" /> {error}
          </div>
        )}
        {draft && (
          <>
            <p className="text-caption text-[var(--muted)] leading-relaxed">
              Choose a TXT file with timestamps like <code>[00:04]</code>, or an SRT or VTT file.
            </p>
            <div className="flex items-center gap-4 flex-wrap -mt-2">
              <input ref={picker} type="file" accept={extensions.join(',')} className="hidden"
                onChange={selectFile} data-testid="transcript-file-input" />
              <button type="button" onClick={() => picker.current?.click()}
                className="flex items-center gap-2 px-5 py-2.5 bg-[var(--accent)] text-white rounded-control text-label font-semibold hover:bg-[var(--accent-deep)] transition-colors shadow-sm">
                <i aria-hidden="true" className="fas fa-cloud-arrow-up" /> Choose Transcript File
              </button>
              {file && <span className="text-label text-[var(--muted)] font-mono break-all">{file.name}</span>}
            </div>
            {file && !savingFile && (
              <div className="mt-1 space-y-4 border-t border-[var(--border)] pt-5">
                <p className="text-label font-semibold text-[var(--text)]">
                  {transcript ? 'This file will replace the current transcript.' : 'Ready to upload'}
                </p>
                <button type="button" onClick={() => void save()}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-control text-label font-semibold text-white bg-[var(--accent)] hover:bg-[var(--accent-deep)] transition-colors">
                  <i aria-hidden="true" className="fas fa-check" /> {transcript ? 'Replace Transcript' : 'Upload Transcript'}
                </button>
              </div>
            )}
          </>
        )}
        {savingFile && (
          <p role="status" className="flex items-center gap-2 text-label text-[var(--muted)]">
            <span aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-[var(--accent)] border-t-transparent" />
            <span className="min-w-0 break-words">Saving {savingFile.name}…</span>
          </p>
        )}
      </div>
    </section>
  );
}
