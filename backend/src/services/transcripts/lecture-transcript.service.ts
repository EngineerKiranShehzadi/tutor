import { createHash } from 'node:crypto';
import path from 'node:path';
import pool, { query } from '../../config/database';
import { AppError } from '../../middleware/errorHandler';
import { likePattern, pageArgs } from '../../utils/paging';
import { isSubtitleExtension, parseSubtitle, parseTimestampedText } from './subtitle-ingestion.service';

export interface PlaybackPosition { videoId: string; positionMs: number }
export interface PlaybackTopicContext {
  chapter: string | null;
  focus: string;
  nearby: string[];
}

interface TranscriptStatus {
  filename: string;
  cueCount: number;
  updatedAt: Date;
  matchesVideo: boolean;
}

interface TranscriptEntry {
  id: number;
  startMs: number;
  endMs: number | null;
  topic: string | null;
  text: string;
}

interface CueRow {
  start_ms: number;
  end_ms: number | null;
  topic: string | null;
  body: string;
  grouped_cues: boolean;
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

export async function getLectureTranscript(lectureId: number): Promise<TranscriptStatus | null> {
  const { rows: [row] } = await query<TranscriptStatus>(
    `SELECT t.filename, t.cue_count AS "cueCount", t.updated_at AS "updatedAt",
            COALESCE(t.video_id = l.youtube_video_id, FALSE) AS "matchesVideo"
     FROM lecture_transcripts t JOIN lectures l ON l.id = t.lecture_id
     WHERE t.lecture_id = $1`, [lectureId]
  );
  return row ?? null;
}

export async function getLectureTranscriptContents(
  lectureId: number,
  filters: Parameters<typeof pageArgs>[0],
): Promise<{ items: TranscriptEntry[]; total: number }> {
  const { search, limit, offset } = pageArgs(filters);
  const { rows: [page] } = await query<{ items: TranscriptEntry[]; total: number }>(
    `WITH matching AS (
       SELECT cue_index AS id, start_ms AS "startMs", end_ms AS "endMs", topic, body AS text
       FROM lecture_transcript_cues
       WHERE lecture_id = $1 AND ($2::text IS NULL OR body ILIKE $2 OR topic ILIKE $2)
     ), page AS (
       SELECT * FROM matching ORDER BY "startMs", id LIMIT $3 OFFSET $4
     )
     SELECT (SELECT count(*)::int FROM matching) AS total,
            COALESCE(json_agg(page ORDER BY page."startMs", page.id), '[]'::json) AS items
     FROM page`,
    [lectureId, search ? likePattern(search) : null, limit, offset],
  );
  return page;
}

export async function saveLectureTranscript(lectureId: number, originalFilename: string, buffer: Buffer) {
  const ext = path.extname(originalFilename).toLowerCase();
  const cues = ext === '.txt' ? parseTimestampedText(buffer)
    : isSubtitleExtension(ext) ? parseSubtitle(buffer, ext) : null;
  if (!cues?.length) throw new AppError('Choose a TXT transcript with timestamps such as [00:04], or an SRT or VTT file.', 422);
  const filename = path.basename(originalFilename).replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 200);
  const hash = createHash('sha256').update(buffer).digest('hex');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [lecture] } = await client.query<{ youtube_video_id: string | null }>(
      'SELECT youtube_video_id FROM lectures WHERE id = $1', [lectureId]
    );
    if (!lecture) throw new AppError('Lecture not found.', 404);

    // The transcript row serializes two replacements. A lookup sees either
    // the complete previous transcript or the complete replacement.
    const update = await client.query(
      `INSERT INTO lecture_transcripts (lecture_id, video_id, filename, file_hash, cue_count)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (lecture_id) DO UPDATE
       SET video_id = EXCLUDED.video_id, filename = EXCLUDED.filename, file_hash = EXCLUDED.file_hash,
           cue_count = EXCLUDED.cue_count, grouped_cues = FALSE, updated_at = NOW()
       WHERE lecture_transcripts.file_hash IS DISTINCT FROM EXCLUDED.file_hash
          OR lecture_transcripts.video_id IS DISTINCT FROM EXCLUDED.video_id`,
      [lectureId, lecture.youtube_video_id, filename, hash, cues.length]
    );
    if (update.rowCount) {
      await client.query('DELETE FROM lecture_transcript_cues WHERE lecture_id = $1', [lectureId]);
      await client.query(
        `INSERT INTO lecture_transcript_cues (lecture_id, cue_index, start_ms, end_ms, topic, body)
         SELECT $1, n, start_ms, end_ms, topic, body
         FROM unnest($2::int[], $3::int[], $4::text[], $5::text[]) WITH ORDINALITY
              AS cues(start_ms, end_ms, topic, body, n)`,
        [lectureId, cues.map(cue => cue.startMs), cues.map(cue => cue.endMs ?? null),
          cues.map(cue => cue.topic ?? null), cues.map(cue => cue.text)]
      );
    }
    await client.query('COMMIT');
    return { unchanged: !update.rowCount, cueCount: cues.length };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export function playbackTopicContext(cues: CueRow[], positionMs: number): PlaybackTopicContext | null {
  const spoken = cues.filter(cue => !/^\s*(?:\[[^\]]+\]\s*)+$/.test(cue.body));
  const before = spoken.filter(cue => cue.start_ms <= positionMs);
  const after = spoken.filter(cue => cue.start_ms > positionMs);
  const latest = before.at(-1);
  const following = after[0];
  const focus = latest && positionMs - (latest.end_ms ?? latest.start_ms) <=
    (latest.grouped_cues ? 90_000 : latest.end_ms === null ? 25_000 : 6_000)
    ? latest : following && following.start_ms - positionMs <= 8_000 ? following : null;
  if (!focus) return null;
  return {
    chapter: focus.topic,
    focus: focus.body.slice(0, 1200),
    nearby: spoken.filter(cue => cue !== focus && (!focus.topic || cue.topic === focus.topic) &&
      cue.start_ms >= focus.start_ms - 35_000 && cue.start_ms <= positionMs + 15_000)
      .map(cue => cue.body.slice(0, 250)),
  };
}

export async function getPlaybackTopicContext(
  lectureId: number, playback: PlaybackPosition
): Promise<PlaybackTopicContext | null> {
  const { rows } = await query<CueRow>(
    `SELECT cue.*, t.grouped_cues
     FROM lectures l JOIN lecture_transcripts t ON t.lecture_id = l.id
     CROSS JOIN LATERAL (
       (SELECT start_ms, end_ms, topic, body, cue_index FROM lecture_transcript_cues
        WHERE lecture_id = l.id AND start_ms BETWEEN $3::int - 90000 AND $3
        ORDER BY start_ms DESC, cue_index DESC LIMIT 6)
       UNION ALL
       (SELECT start_ms, end_ms, topic, body, cue_index FROM lecture_transcript_cues
        WHERE lecture_id = l.id AND start_ms > $3 AND start_ms <= $3::int + 15000
        ORDER BY start_ms, cue_index LIMIT 4)
     ) cue
     WHERE l.id = $1 AND l.youtube_video_id = $2 AND t.video_id = $2
     ORDER BY cue.start_ms, cue.cue_index`,
    [lectureId, playback.videoId, playback.positionMs]
  );
  return playbackTopicContext(rows, playback.positionMs);
}
