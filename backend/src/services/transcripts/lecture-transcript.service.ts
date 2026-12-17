import { createHash } from 'node:crypto';
import path from 'node:path';
import pool, { query } from '../../config/database';
import { AppError } from '../../middleware/errorHandler';
import { likePattern, pageArgs } from '../../utils/paging';
import { isSubtitleExtension, parseSubtitle, parseTimestampedText } from './subtitle-ingestion.service';

interface TranscriptStatus {
  filename: string;
  cueCount: number;
  updatedAt: Date;
}

interface TranscriptEntry {
  id: number;
  startMs: number;
  endMs: number | null;
  topic: string | null;
  text: string;
}

const statusFields = 'filename, cue_count AS "cueCount", updated_at AS "updatedAt"';
const statusQuery = `SELECT ${statusFields} FROM lecture_transcripts WHERE lecture_id = $1`;

export async function getLectureTranscript(lectureId: number): Promise<TranscriptStatus | null> {
  const { rows: [row] } = await query<TranscriptStatus>(statusQuery, [lectureId]);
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
    // Lock the transcript during replacement. The tutor's versioned dataset
    // is managed independently through Teaching Material.
    const update = await client.query<TranscriptStatus>(
      `INSERT INTO lecture_transcripts (lecture_id, video_id, filename, file_hash, cue_count)
       SELECT id, youtube_video_id, $2, $3, $4 FROM lectures WHERE id = $1
       ON CONFLICT (lecture_id) DO UPDATE
       SET video_id = EXCLUDED.video_id, filename = EXCLUDED.filename, file_hash = EXCLUDED.file_hash,
           cue_count = EXCLUDED.cue_count, grouped_cues = FALSE, updated_at = NOW()
       WHERE lecture_transcripts.file_hash IS DISTINCT FROM EXCLUDED.file_hash
       RETURNING ${statusFields}`,
      [lectureId, filename, hash, cues.length]
    );
    const transcript = update.rows[0] ?? (await client.query<TranscriptStatus>(statusQuery, [lectureId])).rows[0];
    if (!transcript) throw new AppError('Lecture not found.', 404);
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
    return { unchanged: !update.rowCount, transcript };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
