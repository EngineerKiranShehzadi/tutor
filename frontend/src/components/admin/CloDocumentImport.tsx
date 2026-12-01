'use client';
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import api from '@/lib/api';
type Lecture = {
  id: number;
  title: string;
};
type Outcome = {
  code: string;
  description: string;
  lectureIds: number[];
};
type Preview = {
  outcomes: Outcome[];
  lectures: Lecture[];
  warnings: string[];
};
const field =
  'w-full rounded-control border border-[var(--border)] bg-[var(--card)] px-3 py-2 text-label text-[var(--text)]';
const uploadAction =
  'inline-flex shrink-0 items-center gap-2 whitespace-nowrap px-5 py-2.5 bg-[var(--accent)] text-white rounded-control text-label font-semibold hover:bg-[var(--accent-deep)] transition-colors';
const extensions = ['.pdf', '.docx'];

// Render the CLO document import.
export function CloDocumentImport({
  courseId,
  onApproved,
}: {
  courseId: number | null;
  onApproved: () => Promise<unknown>;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const analysis = useRef<AbortController | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [approving, setApproving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => () => analysis.current?.abort(), []);

  function selectFile(event: ChangeEvent<HTMLInputElement>) {
    const selected = event.target.files?.[0];
    event.target.value = '';
    if (!selected) return;

    analysis.current?.abort();
    analysis.current = null;
    setAnalyzing(false);
    setPreview(null);
    setNotice('');
    if (!selected.size || !extensions.some(extension => selected.name.toLowerCase().endsWith(extension))) {
      setFile(null);
      setError('Choose a non-empty PDF or DOCX file.');
      return;
    }
    setFile(selected);
    setError('');
  }

  // Update the CLO document import data.
  const update = (index: number, changes: Partial<Outcome>) =>
    setPreview((p) =>
      p ? { ...p, outcomes: p.outcomes.map((o, i) => (i === index ? { ...o, ...changes } : o)) } : p,
    );
  // Load the extract result.
  async function extract() {
    if (!file || courseId === null || analysis.current || approving) return;
    const request = new AbortController();
    analysis.current = request;
    setAnalyzing(true);
    setError('');
    setNotice('');
    try {
      const data = new FormData();
      data.append('file', file);
      const response = await api.post<{
        data: Preview;
      }>(`/clo-documents/preview/${courseId}`, data, {
        headers: { 'Content-Type': 'multipart/form-data' },
        signal: request.signal,
      });
      if (!request.signal.aborted) setPreview(response.data.data);
    } catch (e: any) {
      if (!request.signal.aborted) {
        setError(e?.response?.data?.message ?? e?.message ?? 'Could not read CLO document.');
      }
    } finally {
      if (!request.signal.aborted) {
        analysis.current = null;
        setAnalyzing(false);
      }
    }
  }
  // Load the approve result.
  async function approve() {
    if (!preview || courseId === null || approving) return;
    if (
      !window.confirm(
        'Approve these CLO definitions and selected lecture mappings? Existing CLO performance will not be deleted.',
      )
    )
      return;
    setApproving(true);
    setError('');
    setNotice('');
    try {
      await api.post(`/clo-documents/approve/${courseId}`, { outcomes: preview.outcomes });
      await onApproved();
      setFile(current => current === file ? null : current);
      setPreview(null);
      setNotice('CLO definitions and lecture mappings approved. Future quizzes can use approved CLO scope.');
    } catch (e: any) {
      setError(e?.response?.data?.message ?? e?.message ?? 'Could not approve CLO mappings.');
    } finally {
      setApproving(false);
    }
  }
  return (
    <section className="rounded-card border border-[var(--border)] bg-[var(--card)] p-5 mb-5">
      <h2 className="text-h3 font-semibold text-[var(--text)]">Import CLO document</h2>
      <p className="text-caption text-[var(--muted)] mt-2 mb-4">
        Upload a course CLO PDF or DOCX. AI suggests the outcomes and matches them to existing lecture
        material. Review and approve before use in quiz generation; uploaded content is not used as answer
        evidence.
      </p>
      {courseId !== null && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
          <input ref={picker} aria-label="CLO document" type="file" accept={extensions.join(',')}
            className="hidden" onChange={selectFile} />
          <div className="flex min-w-0 max-w-full items-center gap-3">
            <button type="button" onClick={() => picker.current?.click()} className={`${uploadAction} shadow-sm`}>
              <i aria-hidden="true" className="fas fa-cloud-arrow-up" /> Choose File
            </button>
            {file && <span className="min-w-0 break-all font-mono text-label text-[var(--muted)]">{file.name}</span>}
          </div>
          {file && !analyzing && !preview && !approving && (
            <button type="button" onClick={() => void extract()} className={`${uploadAction} ml-auto`}>
              <i aria-hidden="true" className="fas fa-magnifying-glass" /> Analyze Document
            </button>
          )}
          {(analyzing || approving) && (
            <p role="status" className="ml-auto flex items-center gap-2 text-label text-[var(--muted)]">
              <span aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-[var(--accent)] border-t-transparent" />
              {analyzing ? 'Analyzing document…' : 'Approving CLOs and mappings…'}
            </p>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="mt-3 text-label text-red-700">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-3 text-label text-[var(--accent)]">
          {notice}
        </p>
      )}
      {preview && (
        <div className="mt-5 border-t border-[var(--border)] pt-4">
          <h3 className="text-label font-semibold text-[var(--text)]">
            Review AI suggestions — not yet saved
          </h3>
          {preview.warnings.map((w, i) => (
            <p key={i} className="mt-2 text-caption text-[var(--muted)]">
              {w}
            </p>
          ))}
          <div className="space-y-4 mt-4">
            {preview.outcomes.map((o, i) => (
              <article key={i} className="p-4 rounded-control border border-[var(--border)]">
                <div className="grid grid-cols-1 sm:grid-cols-[160px_1fr] gap-3">
                  <label className="text-caption">
                    Code
                    <input
                      aria-label={'CLO code ' + (i + 1)}
                      className={field + ' mt-1'}
                      maxLength={32}
                      value={o.code}
                      onChange={(e) => update(i, { code: e.target.value })}
                    />
                  </label>
                  <label className="text-caption">
                    Learning outcome
                    <textarea
                      aria-label={'CLO description ' + (i + 1)}
                      className={field + ' mt-1'}
                      rows={2}
                      maxLength={1000}
                      value={o.description}
                      onChange={(e) => update(i, { description: e.target.value })}
                    />
                  </label>
                </div>
                <fieldset className="mt-3">
                  <legend className="text-caption font-semibold">
                    Suggested lecture mappings — confirm relevant lectures
                  </legend>
                  <div className="grid gap-2 mt-2">
                    {preview.lectures.map((l) => (
                      <label key={l.id} className="flex gap-2 items-center text-caption">
                        <input
                          type="checkbox"
                          checked={o.lectureIds.includes(l.id)}
                          onChange={(e) =>
                            update(i, {
                              lectureIds: e.target.checked
                                ? [...o.lectureIds, l.id]
                                : o.lectureIds.filter((x) => x !== l.id),
                            })
                          }
                        />
                        {l.title}
                      </label>
                    ))}
                  </div>
                </fieldset>
              </article>
            ))}
          </div>
          <div className="flex gap-3 mt-4">
            <button
              type="button"
              disabled={approving}
              onClick={() => void approve()}
              className="rounded-control bg-[var(--accent)] px-4 py-2 text-white text-label font-semibold disabled:opacity-50"
            >
              Approve CLOs and mappings
            </button>
            <button
              type="button"
              disabled={approving}
              onClick={() => setPreview(null)}
              className="rounded-control border border-[var(--border)] px-4 py-2 text-label"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
