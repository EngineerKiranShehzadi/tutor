'use client';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { CHAT_QUESTION_MAX_LENGTH } from '@/lib/chat-question';

interface Props {
  question: string;
  disabled: boolean;
  onCancel: () => void;
  onSave: (question: string) => Promise<string | undefined>;
}

export function QuestionEditor({ question, disabled, onCancel, onSave }: Props) {
  const [draft, setDraft] = useState(question);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const edited = draft.trim();
  const maxLength = Math.max(CHAT_QUESTION_MAX_LENGTH, question.length);
  const canSave = Boolean(edited) && edited !== question.trim() && draft.length <= maxLength && !saving && !disabled;

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave) return;
    setSaving(true);
    setError(undefined);
    try {
      const reason = await onSave(edited);
      if (reason) setError(reason);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} className="w-full flex flex-col gap-2">
      <textarea
        ref={textareaRef}
        aria-label="Edit question"
        value={draft}
        maxLength={maxLength}
        rows={3}
        readOnly={saving}
        onChange={event => {
          setDraft(event.target.value);
          setError(undefined);
        }}
        onKeyDown={event => {
          if (event.key === 'Escape' && !saving) onCancel();
        }}
        className="min-h-[5rem] max-h-48 w-full px-4 py-3 rounded-card border border-[var(--border)] bg-white text-label leading-relaxed text-[var(--text)] focus:border-[var(--accent)]"
      />
      {error && <p role="alert" className="text-label text-red-700">{error}</p>}
      <div className="flex items-center justify-end gap-2">
        <div className="relative flex items-center">
          <button
            type="button"
            aria-label="What happens when I save"
            aria-describedby={hintId}
            className="peer w-7 h-7 rounded-control text-[var(--muted)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
          >
            <i className="fas fa-circle-info text-[13px]" aria-hidden="true" />
          </button>
          <span
            id={hintId}
            role="tooltip"
            className="opacity-0 pointer-events-none peer-hover:opacity-100 peer-focus:opacity-100 absolute right-0 top-full z-10 mt-1 w-48 rounded-control bg-[var(--accent)] px-3 py-2 text-[12px] leading-relaxed text-white shadow-sm"
          >
            Saving sends the edited question and restarts this chat from here. Later messages are removed from this chat.
          </span>
        </div>
        <button
          type="button"
          onClick={onCancel}
          disabled={saving}
          className="rounded-control px-3 py-1.5 text-label font-semibold text-[var(--accent)] hover:bg-[var(--accent-soft)] disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={!canSave}
          className="rounded-control bg-[var(--accent)] px-3 py-1.5 text-label font-semibold text-white hover:brightness-110 disabled:bg-[var(--surface)] disabled:text-[var(--muted2)] disabled:cursor-not-allowed"
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </form>
  );
}
