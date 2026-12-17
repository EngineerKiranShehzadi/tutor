'use client';
import Image from 'next/image';
import { useState } from 'react';

import type { AnswerFeedback, ChatMessage } from '@/types';
import { renderAnswer } from '@/lib/format-answer';
import { cn } from '@/lib/cn';
import { QuestionEditor } from './QuestionEditor';

interface Props {
  message:  ChatMessage;
  onSpeak?: (text: string) => void;
  isSpeaking?: boolean;
  showSources?: boolean;
  onRateAnswer?: (turnId: number, feedback: AnswerFeedback | null) => Promise<void>;
  questionActions?: {
    askAgain: () => void;
    edit: () => void;
    editor?: Omit<React.ComponentProps<typeof QuestionEditor>, 'question' | 'disabled'>;
    disabled: boolean;
  };
}

function Action({ icon, label, onClick, active = false, disabled = false, pressed }: {
  icon: string; label: string; onClick: () => void; active?: boolean; disabled?: boolean;
  pressed?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      className={cn(
        'h-6 w-6 rounded-control inline-flex items-center justify-center transition-colors',
        pressed === undefined && 'disabled:opacity-50',
        (active || pressed)
          ? 'text-[var(--accent)] bg-[var(--accent-soft)]'
          : 'text-[var(--muted2)] hover:text-[var(--accent)] hover:bg-[var(--accent-soft)]'
      )}
    >
      <i aria-hidden="true" className={cn(icon, 'text-[12px]')} />
    </button>
  );
}

// Render the message bubble.
export const MessageBubble = ({ message, onSpeak, isSpeaking, questionActions, onRateAnswer, showSources = true }: Props) => {
  const isUser   = message.role === 'user';
  const time     = message.timestamp.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  // Hovering the time shows the day and date, with no time in it: the time is
  // already printed below every question and answer, so repeating it there
  // would say nothing new.
  const dayAndDate = message.timestamp.toLocaleDateString([], {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  });
  const [copied, setCopied] = useState(false);
  const [savingFeedback, setSavingFeedback] = useState(false);
  const [feedbackFailed, setFeedbackFailed] = useState(false);

  const rate = async (feedback: AnswerFeedback) => {
    if (!onRateAnswer || message.turnId === undefined || savingFeedback) return;
    setSavingFeedback(true);
    setFeedbackFailed(false);
    try {
      await onRateAnswer(message.turnId, message.answerFeedback === feedback ? null : feedback);
    } catch {
      setFeedbackFailed(true);
    } finally {
      setSavingFeedback(false);
    }
  };

  const copyMessage = async () => {
    try {
      await navigator.clipboard.writeText(message.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // Clipboard access can be refused; silently leave the icon unchanged
      // rather than showing a tick for something that did not happen.
    }
  };

  if (isUser && questionActions?.editor) {
    return (
      <div className="ml-auto w-full sm:w-[78%]">
        <QuestionEditor question={message.content} disabled={questionActions.disabled} {...questionActions.editor} />
      </div>
    );
  }

  const timestamp = message.id !== 'welcome' && (
    <span className="w-fit text-[12px] text-[var(--muted2)] px-0.5 cursor-default" title={dayAndDate}>
      {time}
    </span>
  );

  return (
    <div className={`flex gap-3 items-end ${isUser ? 'flex-row-reverse' : ''}`}>
      {/* Only the tutor gets a face. A student's own messages are already
          identified by being green and on the right — their initials beside
          every question added nothing and made each one look top-heavy. */}
      {!isUser && (
        <div className="w-10 h-10 rounded-card shrink-0 overflow-hidden">
          <Image src="/agent-avatar.png" alt="AI Tutor" width={40} height={40} className="object-cover w-full h-full" />
        </div>
      )}

      {/* Content */}
      <div className={`max-w-[78%] flex flex-col gap-1 ${isUser ? 'items-end' : ''}`}>
        <div
          className={`px-4 py-3 rounded-card text-label leading-relaxed ${
            isUser
              ? 'bg-[var(--accent)] text-white rounded-br-sm'
              : 'bg-white text-[var(--text)] rounded-bl-sm border border-[var(--border)] shadow-sm'
          }`}
        >
          {message.isStreaming ? (
            <>
              <span className="whitespace-pre-wrap break-words">{message.content}</span>
              <span
                className="inline-block w-[2px] h-[14px] bg-[var(--accent)] ml-[3px] align-middle rounded-sm animate-pulse"
              />
            </>
          ) : isUser ? (
            // A student's own text is never interpreted: what they typed is
            // exactly what they see.
            <span className="whitespace-pre-wrap break-words">{message.content}</span>
          ) : (
            // React elements, never an HTML string: React escapes every text
            // node, so dataset content and model output cannot become markup.
            message.richContent ?? renderAnswer(message.content)
          )}
        </div>

        {showSources && !isUser && !message.isStreaming && Boolean(message.sources?.length) && (
          <ul aria-label="Lecture sources" className="flex flex-wrap gap-1.5 mt-0.5">
            {message.sources?.map(source => (
              <li key={source.id}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-control bg-[var(--gold-soft)] border border-[#e6dcc0] text-[var(--gold)] text-[12px] font-semibold"
                title={`Lecture chunk ${source.id}`}>
                <i aria-hidden="true" className="fas fa-file-lines text-[10px]" />
                {source.locator ?? `Chunk ${source.id}`}
              </li>
            ))}
          </ul>
        )}

        {/* Answer actions */}
        {!isUser && !message.isStreaming && (
          <div className="flex flex-wrap items-center gap-0.5 ml-0.5">
            <Action
              icon={copied ? 'fas fa-check' : 'fas fa-copy'}
              label={copied ? 'Copied' : 'Copy answer'}
              active={copied}
              onClick={copyMessage}
            />
            {onSpeak && (
              <Action
                icon={isSpeaking ? 'fas fa-volume-high' : 'fas fa-volume-low'}
                label={isSpeaking ? 'Stop reading' : 'Read aloud'}
                active={isSpeaking}
                onClick={() => onSpeak(message.content)}
              />
            )}
            {onRateAnswer && message.turnId !== undefined && (
              <>
                <Action
                  icon={message.answerFeedback === 'THUMBS_UP' ? 'fas fa-thumbs-up' : 'far fa-thumbs-up'}
                  label="Thumbs up"
                  pressed={message.answerFeedback === 'THUMBS_UP'}
                  disabled={savingFeedback}
                  onClick={() => void rate('THUMBS_UP')}
                />
                <Action
                  icon={message.answerFeedback === 'THUMBS_DOWN' ? 'fas fa-thumbs-down' : 'far fa-thumbs-down'}
                  label="Thumbs down"
                  pressed={message.answerFeedback === 'THUMBS_DOWN'}
                  disabled={savingFeedback}
                  onClick={() => void rate('THUMBS_DOWN')}
                />
              </>
            )}
            {timestamp}
          </div>
        )}
        {feedbackFailed && <p role="alert" className="text-[12px] text-red-700">Couldn’t save feedback. Try again.</p>}

        {isUser ? (
          <div className="flex items-center gap-0.5">
            {timestamp}
            {questionActions && (
              <>
                <Action icon="fas fa-rotate-right" label="Ask this again" onClick={questionActions.askAgain} disabled={questionActions.disabled} />
                <Action icon="fas fa-pen" label="Edit question" onClick={questionActions.edit} disabled={questionActions.disabled} />
              </>
            )}
            <Action
              icon={copied ? 'fas fa-check' : 'fas fa-copy'}
              label={copied ? 'Copied' : 'Copy question'}
              active={copied}
              onClick={copyMessage}
            />
          </div>
        ) : message.isStreaming && timestamp}
      </div>
    </div>
  );
};
