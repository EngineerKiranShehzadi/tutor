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

// Only tolerate a single insertion, deletion, substitution or adjacent swap
// in a playback cue. Never rewrite the student's stored question or prompt.
function withinOneTypo(actual: string, expected: string): boolean {
  if (actual === expected) return true;
  if (Math.abs(actual.length - expected.length) > 1) return false;
  let i = 0;
  while (actual[i] === expected[i]) i++;
  if (actual.length < expected.length) return actual.slice(i) === expected.slice(i + 1);
  if (actual.length > expected.length) return actual.slice(i + 1) === expected.slice(i);
  return actual.slice(i + 1) === expected.slice(i + 1)
    || (actual[i] === expected[i + 1] && actual[i + 1] === expected[i] && actual.slice(i + 2) === expected.slice(i + 2));
}

const momentPhrases = ['this', 'that'].flatMap(prefix =>
  ['point', 'moment', 'timestamp'].map(noun => prefix + noun));

function mentionsMoment(text: string): boolean {
  // Match the reference as a unit so a misplaced space doesn't defeat both
  // words. Require "at" and word boundaries to avoid matching topic keywords.
  for (const match of text.matchAll(/\bat ([a-z]{1,14})(?: ([a-z]{1,14}))?\b/g)) {
    const [, first, second] = match;
    if (momentPhrases.some(phrase => withinOneTypo(first, phrase)
      || (second && withinOneTypo(first + second, phrase)))) return true;
  }
  return false;
}

// A paused player alone must never hijack an ordinary question or chat follow-up.
export function referencesPlayback(question: string, paused: boolean): boolean {
  const text = question.toLowerCase().replace(/\s+/g, ' ').trim();
  if (/\b(?:your (?:last |previous )?(?:answer|example|reply)|you (?:just )?(?:gave|said|mentioned)|in (?:our|this) chat)\b/.test(text)) return false;
  if (mentionsMoment(text) || /\b(?:at (?:this|that|the (?:current|paused)) (?:point|moment|timestamp|time|part|spot)|where (?:i|we) (?:have |just )?paused|(?:the|this) paused (?:video|part|slide|moment)|at (?:the|my) pause)\b/.test(text)) return true;
  if (!paused) return false;
  if (/\b(?:in|throughout|across) (?:the |this )?(?:whole |entire )?(?:lecture|course)\b/.test(text)) return false;
  for (const match of text.matchAll(/\b(?:which|what) ([a-z]+) (?:is|was|has|did|does)\b|\b(?:this|that|current) ([a-z]+)\b/g)) {
    const noun = match[1] ?? match[2];
    if (noun !== 'examples' && withinOneTypo(noun, 'example')) return true;
  }
  return /\b(?:this|that|current) (?:slide|part|section|step|point|moment|code|formula|diagram|segment|prompt|portion|line|concept)\b/.test(text)
    || /\b(?:what|which|why|how|explain|describe|summari[sz]e)\b.*\b(?:here|right now|on (?:the )?screen|just now)\b/.test(text)
    || /\bwhat(?:'s| is| was) (?:being (?:discussed|explained|shown|demonstrated)|happening|going on)\b/.test(text)
    || /\bwhat (?:does (?:this|that) mean|is meant by (?:this|that))\b/.test(text)
    || /\b(?:what|why|how) (?:is|was|did|does) (?:he|she|the (?:instructor|teacher|lecturer|speaker))\b/.test(text)
    || /\b(?:explain|clarify|summari[sz]e|elaborate on) (?:this|that)(?: to me| again)?[?.! ]*$/.test(text);
}

interface Cue {
  start_ms: number;
  end_ms: number | null;
  topic: string | null;
  body: string;
  grouped_cues: boolean;
}

const exampleStart = /\b(?:example (?:number )?(\d+|one|two|three|four|five|six|seven|eight|nine|ten)|(?:first|second|third|fourth|fifth|next) example)\b/i;

function selectPassage(cues: Cue[], positionMs: number) {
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
  return {
    pausedAt: time, chapter: focus.topic, preceding: lead.map(cue => cue.body).join(' ').slice(-2600),
    atPause: focus.body, continuation: continuation.join(' ').slice(0, 700),
  };
}

interface ExampleSlide { topic: string; task: string }

const numberWords = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const words = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Speech recognition can misspell names. Only use a written task if the
// spoken example number AND title identify it uniquely in this version.
async function matchingSlide(lectureId: number, versionId: number, spoken: string): Promise<ExampleSlide | undefined> {
  const text = words(spoken);
  const heading = Array.from(text.matchAll(new RegExp(exampleStart, 'g'))).at(-1);
  const number = heading?.[1];
  if (!number) return;
  const title = text.slice(heading.index + heading[0].length).trim().split(' ');
  const index = /^\d+$/.test(number) ? Number(number) : numberWords.indexOf(number);
  if (!Number.isSafeInteger(index) || index < 1 || title.length < 2) return;
  const { rows } = await query<ExampleSlide>(
    `SELECT DISTINCT c.topic, c.question AS task
     FROM dataset_version_chunks v JOIN lecture_qna_chunks c ON c.id = v.chunk_id
     WHERE c.lecture_id = $1 AND v.version_id = $2 AND c.topic ~* $3
       AND length(c.topic) <= 180 AND length(c.question) BETWEEN 1 AND 500
       AND c.question !~* '^Source excerpt:'
     LIMIT 32`,
    [lectureId, versionId, `^example[[:space:]]+${index}([[:space:]]|[[:punct:]])`],
  );
  if (rows.length === 32) return; // Cannot rule out a conflicting task.
  const matches = rows.filter(row => {
    const slideTitle = words(row.topic).split(' ').slice(2);
    return slideTitle.length >= 2 && slideTitle.every((word, i) => word === title[i]);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export async function getPlaybackPassage(
  lectureId: number, playback: PlaybackPosition, datasetVersionId?: number | null,
): Promise<string | null> {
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
  const passage = selectPassage(rows, playback.positionMs);
  if (!passage) return null;
  const slide = datasetVersionId
    ? await matchingSlide(lectureId, datasetVersionId, `${passage.preceding} ${passage.atPause}`)
    : undefined;
  return JSON.stringify({ ...passage, matchingSlide: slide });
}
