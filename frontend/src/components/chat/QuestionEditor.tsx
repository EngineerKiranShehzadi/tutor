'use client';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { CHAT_QUESTION_MAX_LENGTH } from '@/lib/chat-question';
import { renderAnswer } from '@/lib/format-answer';

interface Props {
  question: string;
  disabled: boolean;
  generating: boolean;
  onCancel: () => void;
  onSendEdit: (question: string) => Promise<string | undefined>;
}

export function QuestionEditor({ question, disabled, generating, onCancel, onSendEdit }: Props) {
  const [draft, setDraft] = useState(question);
  const [error, setError] = useState<string>();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  const edited = draft.trim();
  const maxLength = Math.max(CHAT_QUESTION_MAX_LENGTH, question.length);
  const canSend = Boolean(edited) && edited !== question.trim() && draft.length <= maxLength && !generating && !disabled;

  useEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSend) return;
    setError(undefined);
    const reason = await onSendEdit(edited);
    if (reason) setError(reason);
  };

  return (
    <form onSubmit={submit} className="w-full flex flex-col gap-2">
      <textarea
        ref={textareaRef}
        aria-label="Edit question"
        value={draft}
        maxLength={maxLength}
        rows={3}
        readOnly={generating}
        onChange={event => {
          setDraft(event.target.value);
          setError(undefined);
        }}
        onKeyDown={event => {
          if (event.key === 'Escape' && !generating) onCancel();
        }}
        className="min-h-[5rem] max-h-48 w-full px-4 py-3 rounded-card border border-[var(--border)] bg-white text-label leading-relaxed text-[var(--text)] focus:border-[var(--accent)]"
      />
      {error && (
        <div role="alert" className="rounded-card border border-[var(--border)] bg-white p-3 text-label leading-relaxed text-[var(--text)]">
          {renderAnswer(error)}
        </div>
      )}
      <div className="flex items-center justify-end gap-2">
        <div className="relative flex items-center">
          <button
            type="button"
            aria-label="What happens when I send an edit"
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
            A complete answer replaces this exchange and removes later messages. If the tutor can only answer part of your question, your chat stays unchanged.
          </span>
        </div>
        <button
          type="button"
          onClick={onCancel}
          disabled={generating}
          className="rounded-control px-3 py-1.5 text-label font-semibold text-[var(--accent)] hover:bg-[var(--accent-soft)] disabled:opacity-50"
        >
          Cancel
        </button>
        {generating ? (
          <span role="status" className="px-3 py-1.5 text-label font-semibold text-[var(--accent)]">Generating answer…</span>
        ) : (
          <button
            type="submit"
            disabled={!canSend}
            className="rounded-control bg-[var(--accent)] px-3 py-1.5 text-label font-semibold text-white hover:brightness-110 disabled:bg-[var(--surface)] disabled:text-[var(--muted2)] disabled:cursor-not-allowed"
          >
            Send edit
          </button>
        )}
      </div>
    </form>
  );
}
