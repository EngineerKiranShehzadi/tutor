import { query } from '../../config/database';
import { AppError } from '../../middleware/errorHandler';

export interface PlaybackPosition {
  videoId: string;
  positionMs: number;
}

export function readPlaybackPosition(value: unknown): PlaybackPosition | undefined {
  if (value == null) return undefined;
  if (typeof value === 'object' && 'videoId' in value && 'positionMs' in value &&
      typeof value.videoId === 'string' && /^[\w-]{11}$/.test(value.videoId) &&
      typeof value.positionMs === 'number' && Number.isSafeInteger(value.positionMs) &&
      value.positionMs >= 0 && value.positionMs < 101 * 3_600_000) {
    return { videoId: value.videoId, positionMs: value.positionMs };
  }
  throw new AppError('Invalid video playback position.', 400);
}

// A paused player alone must never hijack an ordinary question or chat follow-up.
export function referencesPlayback(question: string, paused: boolean): boolean {
  const text = question.toLowerCase().replace(/\s+/g, ' ').trim();
  if (/\b(?:your (?:last |previous )?(?:answer|example|reply)|you (?:just )?(?:gave|said|mentioned)|in (?:our|this) chat)\b/.test(text)) return false;
  if (/\b(?:at (?:this|that|the (?:current|paused)) (?:point|moment|timestamp|time|part)|where (?:i|we) (?:have |just )?paused|(?:the|this) paused (?:video|part|slide|moment)|at (?:the|my) pause)\b/.test(text)) return true;
  if (!paused) return false;
  return /\b(?:this|that|current) (?:example|slide|part|section|step|point|moment|code|formula|diagram|segment|prompt|portion|line|concept)\b/.test(text)
    || /\b(?:what|which|why|how|explain|describe|summari[sz]e)\b.*\b(?:here|right now|on (?:the )?screen|just now)\b/.test(text)
    || /\bwhat(?:'s| is| was) (?:being (?:discussed|explained|shown|demonstrated)|happening|going on)\b/.test(text)
    || /\bwhat (?:does (?:this|that) mean|is meant by (?:this|that))\b/.test(text)
    || /\b(?:what|why|how) (?:is|was|did|does) (?:he|she|the (?:instructor|teacher|lecturer|speaker))\b/.test(text)
    || /\b(?:which|what) example (?:is|was|has|did|does)\b/.test(text)
    || /\b(?:explain|clarify|summari[sz]e|elaborate on) (?:this|that)(?: to me| again)?[?.! ]*$/.test(text);
}

interface Cue {
  start_ms: number;
  end_ms: number | null;
  topic: string | null;
  body: string;
  grouped_cues: boolean;
}

const exampleStart = /\b(?:example (?:number )?(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten)|(?:first|second|third|fourth|fifth|next) example)\b/i;

export function playbackPassage(cues: Cue[], positionMs: number): string | null {
  const spoken = cues.filter(cue => !/^\s*(?:\[[^\]]+\]\s*)+$/.test(cue.body));
  const before = spoken.filter(cue => cue.start_ms <= positionMs);
  const focus = before.at(-1);
  if (!focus) return null;
  // TXT transcripts have start times only. Do not bridge silence or a missing transcript tail.
  const expires = focus.end_ms !== null ? focus.end_ms + 3000 : focus.start_ms + (focus.grouped_cues ? 90000 : 25000);
  if (positionMs > expires) return null;

  // The current caption often completes a sentence. Walk back to its example
  // heading, stopping at a chapter change, a gap or the bounded lookback.
  let start = before.length - 1;
  while (start > 0 && !exampleStart.test(before[start].body)) {
    const previous = before[start - 1];
    const gap = before[start].start_ms - (previous.end_ms ?? previous.start_ms);
    if (previous.topic !== focus.topic || gap > (previous.grouped_cues ? 90000 : 25000)) break;
    start--;
  }
  // Without a heading only the immediately preceding discussion is relevant.
  const hasHeading = exampleStart.test(before[start].body);
  const lead = before.slice(start, -1).filter(cue => hasHeading || positionMs - cue.start_ms <= 40000);
  const continuation: string[] = [];
  for (const cue of spoken) {
    if (cue.start_ms <= positionMs) continue;
    if (cue.start_ms > positionMs + 12000 || cue.topic !== focus.topic || exampleStart.test(cue.body)) break;
    continuation.push(cue.body);
  }

  const seconds = Math.floor(positionMs / 1000);
  const time = [Math.floor(seconds / 60), String(seconds % 60).padStart(2, '0')].join(':');
  return JSON.stringify({
    pausedAt: time, chapter: focus.topic, preceding: lead.map(cue => cue.body).join(' ').slice(-2600),
    atPause: focus.body, continuation: continuation.join(' ').slice(0, 700),
  });
}

export async function getPlaybackPassage(lectureId: number, playback: PlaybackPosition): Promise<string | null> {
  const { rows } = await query<Cue>(
    `SELECT c.start_ms, c.end_ms, left(c.topic, 200) AS topic, left(c.body, 1200) AS body, t.grouped_cues
     FROM lectures l JOIN lecture_transcripts t ON t.lecture_id = l.id
     CROSS JOIN LATERAL (
       (SELECT * FROM lecture_transcript_cues
        WHERE lecture_id = l.id AND start_ms BETWEEN $3::int - 150000 AND $3
        ORDER BY start_ms DESC, cue_index DESC LIMIT 60)
       UNION ALL
       (SELECT * FROM lecture_transcript_cues
        WHERE lecture_id = l.id AND start_ms > $3 AND start_ms <= $3::int + 12000
        ORDER BY start_ms, cue_index LIMIT 8)
     ) c
     WHERE l.id = $1 AND l.youtube_video_id = $2 AND t.video_id = $2
     ORDER BY c.start_ms, c.cue_index`,
    [lectureId, playback.videoId, playback.positionMs],
  );
  return playbackPassage(rows, playback.positionMs);
}
