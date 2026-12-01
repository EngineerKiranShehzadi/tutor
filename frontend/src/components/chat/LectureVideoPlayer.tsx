'use client';

import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import type { PlaybackPosition } from '@/lib/chat-stream';

interface YoutubePlayer {
  getPlayerState(): number;
  getCurrentTime(): number;
  getVideoUrl(): string;
  destroy(): void;
}
type YoutubeApi = {
  Player: new (frame: HTMLIFrameElement, options: {
    events: { onReady: (event: { target: YoutubePlayer }) => void };
  }) => YoutubePlayer;
};
type YoutubeWindow = Window & { YT?: YoutubeApi; onYouTubeIframeAPIReady?: () => void };

let youtubeLoading: Promise<YoutubeApi> | undefined;

function loadYoutubeApi(): Promise<YoutubeApi> {
  const host = window as YoutubeWindow;
  if (host.YT?.Player) return Promise.resolve(host.YT);
  if (youtubeLoading) return youtubeLoading;
  youtubeLoading = new Promise<YoutubeApi>((resolve, reject) => {
    const script = document.createElement('script');
    const previousReady = host.onYouTubeIframeAPIReady;
    const cleanup = () => {
      clearTimeout(timeout);
      host.onYouTubeIframeAPIReady = previousReady;
    };
    const fail = () => {
      cleanup();
      script.remove();
      reject(new Error('YouTube player API unavailable'));
    };
    const timeout = setTimeout(fail, 15_000);
    host.onYouTubeIframeAPIReady = () => {
      if (!host.YT?.Player) { fail(); return; }
      cleanup();
      resolve(host.YT);
      previousReady?.();
    };
    script.src = 'https://www.youtube.com/iframe_api';
    script.async = true;
    script.onerror = fail;
    document.head.appendChild(script);
  }).catch(error => {
    youtubeLoading = undefined;
    throw error;
  });
  return youtubeLoading;
}

export interface LectureVideoHandle {
  getPausedPlayback(): PlaybackPosition | undefined;
}

export const LectureVideoPlayer = forwardRef<LectureVideoHandle, { videoId: string }>(({ videoId }, ref) => {
  const container = useRef<HTMLDivElement>(null);
  const readyPlayer = useRef<YoutubePlayer | null>(null);
  useImperativeHandle(ref, () => ({
    getPausedPlayback: () => {
      const player = readyPlayer.current;
      try {
        if (!player || player.getPlayerState() !== 2) return undefined;
        const currentVideo = new URL(player.getVideoUrl()).searchParams.get('v');
        if (currentVideo !== videoId) return undefined;
        const positionMs = Math.round(player.getCurrentTime() * 1000);
        return Number.isSafeInteger(positionMs) && positionMs >= 0 ? { videoId, positionMs } : undefined;
      } catch {
        return undefined;
      }
    },
  }), [videoId]);

  useEffect(() => {
    const iframe = document.createElement('iframe');
    const url = new URL(`https://www.youtube.com/embed/${encodeURIComponent(videoId)}`);
    url.search = new URLSearchParams({
      rel: '0', modestbranding: '1', enablejsapi: '1', origin: window.location.origin,
    }).toString();
    iframe.src = url.href;
    iframe.title = 'Lecture video';
    iframe.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture';
    iframe.allowFullscreen = true;
    iframe.referrerPolicy = 'strict-origin-when-cross-origin';
    iframe.className = 'w-full h-full border-0';
    container.current?.appendChild(iframe);

    let mounted = true;
    let player: YoutubePlayer | undefined;
    loadYoutubeApi().then(api => {
      if (!mounted) return;
      player = new api.Player(iframe, {
        events: { onReady: ({ target }) => { if (mounted) readyPlayer.current = target; } },
      });
    }).catch(() => {
      // The normal iframe can still play when the optional timestamp API fails.
    });
    return () => {
      mounted = false;
      readyPlayer.current = null;
      player?.destroy();
      iframe.remove();
    };
  }, [videoId]);

  return <div ref={container} className="w-full h-full" />;
});

LectureVideoPlayer.displayName = 'LectureVideoPlayer';
