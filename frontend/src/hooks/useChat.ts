'use client';
import { useState, useCallback, useRef, useEffect, useMemo, createElement, Fragment } from 'react';
import { useMutation, useLazyQuery } from '@apollo/client';
import type { AnswerFeedback, ChatMessage, ChunkSource } from '@/types';
import { v4 as uuidv4 } from 'uuid';
import { streamAsk, StreamUnavailableError, type AskStage, type AskStreamResult, type PlaybackPosition } from '@/lib/chat-stream';
import { serverMessage, FALLBACK_REPLY } from '@/lib/chat-errors';
import { ChatSessionGuard } from '@/lib/chat-session-guard';
import type { TutoringMode } from '@/lib/tutoring-mode';
import { useVoice } from './useVoice';
import {
  ASK_LECTURE_AGENT_MUTATION,
  CHAT_SESSIONS_QUERY,
  SESSION_HISTORY_QUERY,
  CREATE_CHAT_SESSION_MUTATION,
  SET_ANSWER_FEEDBACK_MUTATION,
} from '@/graphql/chat.mutations';

interface HistoryEntry {
  id: number;
  question: string;
  answer: string;
  answerFeedback: AnswerFeedback | null;
  sources: ChunkSource[];
  createdAt: string;
}

interface QuestionRevision {
  replaceFromTurnId?: number;
  keepLoaded: number;
  keepLocal: number;
}

export interface ChatSession {
  id:            number;
  title:         string;
  messageCount:  number;
  firstQuestion: string | null;
  createdAt:     string;
  updatedAt:     string;
}


// Build the entry to messages value.
function entryToMessages(entry: HistoryEntry): ChatMessage[] {
  return [
    {
      id:        `db-user-${entry.id}`,
      turnId:    entry.id,
      role:      'user',
      type:      'text',
      content:   entry.question,
      timestamp: new Date(entry.createdAt),
    },
    {
      id:        `db-ai-${entry.id}`,
      turnId:    entry.id,
      role:      'ai',
      type:      'text',
      content:   entry.answer,
      answerFeedback: entry.answerFeedback,
      sources:   entry.sources,
      timestamp: new Date(entry.createdAt),
    },
  ];
}

export interface UseChatOptions {
  getPausedPlayback?: () => PlaybackPosition | undefined;
  /**
   * Called with the server's FINAL (guardrail-checked) answer text once it is
   * known — never with a streamed draft. Return true when the caller speaks it
   * itself (e.g. the 3D teacher avatar), so the built-in auto-speak is skipped
   * and two voices never play at once.
   */
  onFinalAnswer?: (answer: string, info: { spokenQuestion: boolean }) => boolean | void;
  /** Called when no answer could be obtained (stream and GraphQL fallback both failed). */
  onAnswerError?: () => void;
}

// Provide chat for the calling component.
export const useChat = (lectureTitle: string, lectureId: number, agentName: string, options?: UseChatOptions) => {
  const [currentSessionId,  setCurrentSessionId]  = useState<number | null>(null);
  const [sessionMessages,   setSessionMessages]   = useState<ChatMessage[]>([]);
  const [localMessages,     setLocalMessages]     = useState<ChatMessage[]>([]);
  const [progressStage, setProgressStage] = useState<AskStage>('processing');
  // A request has exactly one progress indicator, either beside the edit
  // or at the end of the conversation for a new question.
  const [pendingRequest, setPendingRequest] = useState<'question' | 'edit' | null>(null);
  const [isLoadingSession,  setIsLoadingSession]  = useState(true);
  const optionsRef          = useRef<UseChatOptions | undefined>(options);
  optionsRef.current       = options;
  const [sessionsRefreshKey, setSessionsRefreshKey] = useState(0);
  const [inputText,         setInputText]         = useState('');
  const [tutoringMode, setTutoringMode] = useState<TutoringMode>('ACADEMIC');
  const tutoringModeRef = useRef<TutoringMode>('ACADEMIC');
  // Choose the tutoring mode.
  const chooseTutoringMode = useCallback((mode:TutoringMode)=>{
    tutoringModeRef.current=mode;
    setTutoringMode(mode);
  },[]);
  const [autoSpeak,         setAutoSpeak]         = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return localStorage.getItem('askaitutor_autospeak') === 'true';
  });

  const autoSpeakRef       = useRef(autoSpeak);
  // True while the text in the box arrived from the microphone. A question
  // asked out loud is answered out loud; a typed one is not, unless the
  // student has turned auto-speak on. Set by the transcript handler, cleared
  // the moment anything is typed, and consumed when a question is sent.
  const cameFromVoiceRef   = useRef(false);
  const voiceSpeakRef      = useRef<(text: string) => void>(() => {});
  const streamTimerRef     = useRef<ReturnType<typeof setInterval> | null>(null);
  // Aborts an in-flight live stream when the user switches/creates a session
  const streamAbortRef      = useRef<AbortController | null>(null);
  // Single source of truth for "which session may be used now". A session
  // belongs to one lecture; the guard drops it the moment the lecture changes
  // and refuses stale async results (see lib/chat-session-guard.ts).
  const sessionGuardRef    = useRef<ChatSessionGuard>(new ChatSessionGuard());

  const [fetchSessions]        = useLazyQuery(CHAT_SESSIONS_QUERY,         { fetchPolicy: 'network-only' });
  const [fetchSessionHistory]  = useLazyQuery(SESSION_HISTORY_QUERY,       { fetchPolicy: 'network-only' });
  const [askLectureAgent]      = useMutation(ASK_LECTURE_AGENT_MUTATION);
  const [createSessionMut]     = useMutation(CREATE_CHAT_SESSION_MUTATION);
  const [setAnswerFeedback]    = useMutation<{ setAnswerFeedback: AnswerFeedback | null }>(SET_ANSWER_FEEDBACK_MUTATION);

  const welcomeMsg: ChatMessage = useMemo(() => ({
    id:        'welcome',
    role:      'ai',
    type:      'text',
    content:   `Hi! I'm ${agentName}, your AI tutor for ${lectureTitle}. Ask me anything covered in this lecture!`,
    // React elements, not an HTML string: agentName and lectureTitle are admin
    // data and are escaped like any other text.
    richContent: createElement(Fragment, null,
      "Hi! I'm ", createElement('strong', null, agentName),
      ', your AI tutor for ', createElement('strong', null, lectureTitle),
      '. Ask me anything covered in this lecture!'),
    // Built once per lecture. This hook re-runs on every keystroke, so a
    // bare new Date() here would reset the greeting's clock each time.
    timestamp: new Date(),
  }), [agentName, lectureTitle]);

  // Load the session messages.
  // ── Load messages for a session into state ────────────────
  const loadSessionMessages = useCallback(async (sessionId: number) => {
    const guard = sessionGuardRef.current;
    const token = guard.currentToken();
    const { data } = await fetchSessionHistory({ variables: { sessionId } });
    // A response for a session that stopped being the active one (the
    // student switched lecture/session meanwhile) must not replace the
    // messages now on screen.
    if (!guard.isCurrent(token) || guard.activeSessionId() !== sessionId) return;
    const entries: HistoryEntry[] = data?.sessionHistory ?? [];
    setSessionMessages(entries.flatMap(entryToMessages));
  }, [fetchSessionHistory]);

  // ── On mount / lecture change: load most recent session or auto-create one ─
  useEffect(() => {
    const guard = sessionGuardRef.current;
    // A chat session belongs to exactly one lecture. The moment the lecture
    // changes, drop the previous lecture's session and anything in flight for
    // it — before the new lecture's sessions have loaded — so nothing can be
    // submitted against (or restored from) the old lecture.
    const token = guard.begin(lectureId);
    if (streamTimerRef.current) {
      clearInterval(streamTimerRef.current);
      streamTimerRef.current = null;
    }
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    setPendingRequest(null);
    setCurrentSessionId(null);
    setSessionMessages([]);
    setLocalMessages([]);

    if (!lectureId || isNaN(lectureId)) return;

    // Load the init result.
    const init = async () => {
      setIsLoadingSession(true);
      try {
        const { data } = await fetchSessions({ variables: { lectureId } });
        if (!guard.isCurrent(token)) return;

        const sessions: ChatSession[] = data?.chatSessions ?? [];
        if (sessions.length > 0) {
          const latest = sessions[0];
          if (!guard.activate(token, latest.id)) return;
          setCurrentSessionId(latest.id);
          await loadSessionMessages(latest.id);
        } else {
          const { data: cd } = await createSessionMut({ variables: { lectureId } });
          if (!guard.isCurrent(token)) return;
          const ns = cd?.createChatSession as ChatSession | undefined;
          if (ns && guard.activate(token, ns.id)) {
            setCurrentSessionId(ns.id);
            setSessionMessages([]);
          }
        }
      } catch (err) {
        console.error('[CHAT] Init error:', err);
      } finally {
        if (guard.isCurrent(token)) setIsLoadingSession(false);
      }
    };

    init();
  }, [lectureId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { chooseTutoringMode('ACADEMIC'); }, [lectureId, chooseTutoringMode]);

  // Select the session.
  // ── Select an existing session ────────────────────────────
  const selectSession = useCallback(async (sessionId: number) => {
    // Mode is scoped to the active session; do not carry it into another session.
    chooseTutoringMode('ACADEMIC');
    const guard = sessionGuardRef.current;
    if (sessionId === guard.activeSessionId()) return;
    if (streamTimerRef.current) {
      clearInterval(streamTimerRef.current);
      streamTimerRef.current = null;
    }
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    setPendingRequest(null);
    setLocalMessages([]);
    const token = guard.begin(lectureId);
    guard.activate(token, sessionId);
    setCurrentSessionId(sessionId);
    setIsLoadingSession(true);
    try {
      await loadSessionMessages(sessionId);
    } finally {
      if (guard.isCurrent(token)) setIsLoadingSession(false);
    }
  }, [lectureId, loadSessionMessages, chooseTutoringMode]);

  // Create the new session.
  // ── Create a new session and switch to it ─────────────────
  const createNewSession = useCallback(async () => {
    chooseTutoringMode('ACADEMIC');
    if (streamTimerRef.current) {
      clearInterval(streamTimerRef.current);
      streamTimerRef.current = null;
    }
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    setPendingRequest(null);
    const guard = sessionGuardRef.current;
    const previousSession = guard.sessionFor(lectureId);
    const token = guard.begin(lectureId);
    setIsLoadingSession(true);
    try {
      const { data } = await createSessionMut({ variables: { lectureId } });
      const ns = data?.createChatSession as ChatSession | undefined;
      if (!ns) throw new Error('No session returned');
      if (guard.activate(token, ns.id)) {
        setCurrentSessionId(ns.id);
        setLocalMessages([]);
        setSessionMessages([]);
        setSessionsRefreshKey(k => k + 1);
      }
    } catch (err) {
      if (previousSession !== null && guard.activate(token, previousSession)) {
        setLocalMessages([]);
        await loadSessionMessages(previousSession).catch(() => undefined);
      }
      console.error('[CHAT] Create session error:', err);
    } finally {
      if (guard.isCurrent(token)) setIsLoadingSession(false);
    }
  }, [lectureId, createSessionMut, chooseTutoringMode, loadSessionMessages]);

  // Typewriter animation for answers that arrive whole (greetings, summaries,
  // cached answers, guardrail fallbacks, or the GraphQL fallback path).
  const animateAnswer = useCallback((rawAnswer: string, sources: ChunkSource[], turnId?: number, speakHandled = false, spokenQuestion = false) => {

    const words = rawAnswer.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
    const msgId = uuidv4();

    setLocalMessages(prev => [...prev, {
      id: msgId, turnId, role: 'ai', type: 'text',
      content: '', sources, timestamp: new Date(),
      isStreaming: true,
    }]);
    if (spokenQuestion && !speakHandled) {
      voiceSpeakRef.current(rawAnswer);
    }

    let idx = 0;
    const step = Math.max(1, Math.ceil(words.length / 20));
    streamTimerRef.current = setInterval(() => {
      idx = Math.min(words.length, idx + step);
      const partial = words.slice(0, idx).join(' ');
      setLocalMessages(prev =>
        prev.map(m => m.id === msgId ? { ...m, content: partial } : m)
      );
      if (idx >= words.length) {
        clearInterval(streamTimerRef.current!);
        streamTimerRef.current = null;
        setLocalMessages(prev =>
          prev.map(m => m.id === msgId ? { ...m, content: rawAnswer, isStreaming: false } : m)
        );
        // Refresh sidebar so session title + updated_at update
        setSessionsRefreshKey(k => k + 1);
        console.log(`[CHAT] ✅ Stream complete (${rawAnswer.length} chars)`);
      }
    }, 25);
  }, []);

  // ── Send a message in the current session ─────────────────
  const sendMessage = useCallback(
    async (content: string, revision?: QuestionRevision): Promise<string | undefined> => {
      // Only a session activated for THIS lecture is ever returned (null while
      // a lecture switch is still loading), so a stale id is never submitted.
      const sessionId = sessionGuardRef.current.sessionFor(lectureId);
      if (!content.trim() || !sessionId || isLoadingSession) return 'The chat is still loading. Please try again.';
      if (streamAbortRef.current || streamTimerRef.current) return 'Please wait for the current reply.';
      // Identifies the lecture selection this request belongs to; a reply that
      // arrives after the student switched lecture is discarded below.
      const requestToken = sessionGuardRef.current.currentToken();
      // Read once per request and cleared immediately, so a later typed
      // question is never treated as spoken.
      const spokenQuestion = !revision && cameFromVoiceRef.current;
      const requestedMode = process.env.NEXT_PUBLIC_ADAPTIVE_TUTORING_MODES_ENABLED === 'true'
        ? tutoringModeRef.current : undefined;
      cameFromVoiceRef.current = false;

      const controller = new AbortController();
      streamAbortRef.current = controller;
      const isCurrent = () => streamAbortRef.current === controller &&
        sessionGuardRef.current.isCurrent(requestToken) &&
        sessionGuardRef.current.activeSessionId() === sessionId;

      const userMsg: ChatMessage = {
        id: uuidv4(), role: 'user', type: 'text', content, timestamp: new Date(),
      };
      if (!revision) setLocalMessages(prev => [...prev, userMsg]);
      setPendingRequest(revision ? 'edit' : 'question');
      setProgressStage('processing');

      const acceptReply = (reply: AskStreamResult) => {
        if (!isCurrent()) return;
        const { answer, sources, turnId } = reply;
        if (revision) {
          if (turnId === undefined) return `${answer}\n\nYour original chat is unchanged.`;
          setSessionMessages(prev => prev.slice(0, revision.keepLoaded));
          setLocalMessages(prev => [...prev.slice(0, revision.keepLocal), { ...userMsg, turnId }]);
        } else if (turnId !== undefined) {
          setLocalMessages(prev => prev.map(msg => msg.id === userMsg.id ? { ...msg, turnId } : msg));
        }

        const speakHandled = optionsRef.current?.onFinalAnswer?.(answer, { spokenQuestion }) === true;
        animateAnswer(answer, sources, turnId, speakHandled, spokenQuestion);
      };
      const input = {
        lectureId, sessionId, question: content, tutoringMode: requestedMode, replaceFromTurnId: revision?.replaceFromTurnId,
        // Snapshot once, including for a later GraphQL retry if the player moves.
        playback: optionsRef.current?.getPausedPlayback?.(),
      };
      try {
        const result = await streamAsk(
          input,
          { onStage: stage => {
            if (isCurrent()) setProgressStage(stage);
          } },
          controller.signal,
        );
        return acceptReply(result);
      } catch (err) {
        if (!isCurrent() || (err as Error).name === 'AbortError') return;
        // The server's own reason (question too long, tutor not ready, session
        // not found, couldn't check the answer, rate limit…) when it gave one.
        let errorReply = serverMessage(err) ?? FALLBACK_REPLY;

        // Stream never started → the server did not answer, so the GraphQL
        // path is a safe fallback (it also handles access-token refresh).
        if (err instanceof StreamUnavailableError) {
          console.warn('[CHAT] ⚠️ Stream unavailable, falling back to GraphQL:', (err as Error).message);
          try {
            const { data } = await askLectureAgent({ variables: { input } });
            if (!isCurrent()) return;
            const response = data?.askLectureAgent;
            if (response?.answer) {
              return acceptReply({
                answer: response.answer, sources: response.sources ?? [], turnId: response.turnId ?? undefined,
              });
            }
          } catch (gqlErr) {
            console.error('[CHAT] ❌ Error:', gqlErr);
            errorReply = serverMessage(gqlErr) ?? FALLBACK_REPLY;
          }
        } else {
          console.error('[CHAT] ❌ Stream error:', err);
        }

        if (!isCurrent()) return;
        optionsRef.current?.onAnswerError?.();
        if (revision) return errorReply;
        setLocalMessages(prev => [...prev, {
          id: uuidv4(), role: 'ai', type: 'text', content: errorReply, timestamp: new Date(),
        }]);
      } finally {
        if (isCurrent()) {
          streamAbortRef.current = null;
          setPendingRequest(null);
        }
      }
    },
    [lectureId, isLoadingSession, askLectureAgent, animateAnswer]
  );

  const reviseMessage = (message: ChatMessage, content: string) => {
    const history = [...sessionMessages, ...localMessages];
    const index = history.findIndex(item => item.id === message.id);
    if (index < 0) return Promise.resolve('This question is no longer in this chat.');
    return sendMessage(content, {
      // A failed send is local only. If a later turn was saved, rewind from there instead.
      replaceFromTurnId: history.slice(index).find(item => item.turnId !== undefined)?.turnId,
      keepLoaded: index,
      keepLocal: Math.max(0, index - sessionMessages.length),
    });
  };

  const rateAnswer = async (turnId: number, feedback: AnswerFeedback | null) => {
    const { data } = await setAnswerFeedback({ variables: { turnId, feedback } });
    if (!data) throw new Error('Feedback could not be saved');
    const updateAnswer = (messages: ChatMessage[]) => messages.map(message =>
      message.role === 'ai' && message.turnId === turnId
        ? { ...message, answerFeedback: data.setAnswerFeedback }
        : message
    );
    setSessionMessages(updateAnswer);
    setLocalMessages(updateAnswer);
  };

  // ── Voice ────────────────────────────────────────────────
  const voice = useVoice({
    // Handle the transcript ready event.
    onTranscriptReady: (text: string) => { cameFromVoiceRef.current = true; setInputText(text); },
    enabled: true,
  });

  autoSpeakRef.current  = autoSpeak;
  voiceSpeakRef.current = voice.speak;

  useEffect(() => {
    return () => {
      if (streamTimerRef.current) clearInterval(streamTimerRef.current);
      streamAbortRef.current?.abort();
    };
  }, []);

  // Toggle the auto speak.
  const toggleAutoSpeak = useCallback(() => {
    setAutoSpeak(prev => {
      const next = !prev;
      localStorage.setItem('askaitutor_autospeak', String(next));
      if (!next) voice.stopSpeaking();
      return next;
    });
  }, [voice.stopSpeaking]); // eslint-disable-line react-hooks/exhaustive-deps

  const messages = useMemo(() => [welcomeMsg, ...sessionMessages, ...localMessages], [welcomeMsg, sessionMessages, localMessages]);

  // The setter the text box uses. Typing (or clearing after a send) means the
  // next question is not a spoken one.
  const setInputTextTyped = useCallback((val: string) => {
    cameFromVoiceRef.current = false;
    setInputText(val);
  }, []);

  return {
    tutoringMode,
    setTutoringMode: chooseTutoringMode,
    messages,
    isTyping: pendingRequest === 'question',
    isGeneratingEdit: pendingRequest === 'edit',
    progressStage,
    isLoadingSession,
    isAnswerPending: pendingRequest !== null || localMessages.some(message => message.isStreaming),
    currentSessionId,
    sessionsRefreshKey,
    inputText,
    setInputText: setInputTextTyped,
    sendMessage,
    reviseMessage,
    rateAnswer,
    selectSession,
    createNewSession,
    agentName,
    autoSpeak,
    toggleAutoSpeak,
    isRecording:       voice.isListening,
    isSpeaking:        voice.isSpeaking,
    interimText:       voice.interimText,
    toggleRecording:   voice.toggleListening,
    speak:             voice.speak,
    stopSpeaking:      voice.stopSpeaking,
    isSpeechSupported: voice.isSupported.stt,
  };
};
