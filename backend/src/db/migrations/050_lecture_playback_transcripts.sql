CREATE TABLE lecture_transcripts (
  lecture_id INT PRIMARY KEY REFERENCES lectures(id) ON DELETE CASCADE,
  video_id TEXT,
  filename TEXT NOT NULL,
  file_hash TEXT,
  grouped_cues BOOLEAN NOT NULL DEFAULT FALSE,
  cue_count INT NOT NULL CHECK (cue_count > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE lecture_transcript_cues (
  lecture_id INT NOT NULL REFERENCES lecture_transcripts(lecture_id) ON DELETE CASCADE,
  cue_index INT NOT NULL,
  start_ms INT NOT NULL CHECK (start_ms >= 0),
  end_ms INT CHECK (end_ms > start_ms),
  topic TEXT,
  body TEXT NOT NULL,
  PRIMARY KEY (lecture_id, cue_index)
);

CREATE INDEX idx_lecture_transcript_cue_time ON lecture_transcript_cues (lecture_id, start_ms, cue_index);

-- Keep published transcripts from the earlier implementation. The old
-- versions may contain grouped captions, whose original offsets are retained.
CREATE TEMP TABLE transcript_backfill ON COMMIT DROP AS
SELECT l.id AS lecture_id, l.youtube_video_id AS video_id,
       COALESCE(v.source_filename, l.transcript_original_filename, 'Lecture transcript') AS filename,
       v.activated_at,
       row_number() OVER (PARTITION BY l.id ORDER BY c.start_time, c.id)::int AS cue_index,
       (split_part(c.start_time, ':', 1)::int * 3600000
         + split_part(c.start_time, ':', 2)::int * 60000
         + split_part(c.start_time, ':', 3)::numeric * 1000)::int AS start_ms,
       CASE WHEN c.end_time ~ '^[0-9]{2,3}:[0-9]{2}:[0-9]{2}[.][0-9]{3}$'
         THEN (split_part(c.end_time, ':', 1)::int * 3600000
           + split_part(c.end_time, ':', 2)::int * 60000
           + split_part(c.end_time, ':', 3)::numeric * 1000)::int
       END AS end_ms,
       c.topic, c.answer AS body
FROM lectures l
JOIN dataset_versions v ON v.id = COALESCE(l.active_transcript_version_id, (
  SELECT existing.id FROM dataset_versions existing
  WHERE existing.lecture_id = l.id AND existing.material_kind = 'TRANSCRIPT' AND existing.status = 'ACTIVE'
)) AND v.material_kind = 'TRANSCRIPT'
JOIN dataset_version_chunks d ON d.version_id = v.id AND d.chunk_index = 0
JOIN lecture_qna_chunks c ON c.id = d.chunk_id AND c.material_kind = 'TRANSCRIPT'
WHERE c.start_time ~ '^[0-9]{2,3}:[0-9]{2}:[0-9]{2}[.][0-9]{3}$';

INSERT INTO lecture_transcripts (lecture_id, video_id, filename, grouped_cues, cue_count, updated_at)
SELECT lecture_id, video_id, filename, TRUE, count(*)::int, COALESCE(activated_at, NOW())
FROM transcript_backfill GROUP BY lecture_id, video_id, filename, activated_at;

INSERT INTO lecture_transcript_cues (lecture_id, cue_index, start_ms, end_ms, topic, body)
SELECT lecture_id, cue_index, start_ms, CASE WHEN end_ms > start_ms THEN end_ms END, topic, body
FROM transcript_backfill;

-- Older caches may have used transcript text as evidence, including before
-- transcript_version_id was introduced. Keep chat records and source IDs.
UPDATE rag_answer_memory m SET cache_eligible = FALSE
WHERE m.transcript_version_id IS NOT NULL
   OR EXISTS (
     SELECT 1 FROM dataset_version_chunks d JOIN lecture_qna_chunks c ON c.id = d.chunk_id
     WHERE d.version_id = m.dataset_version_id AND c.material_kind = 'TRANSCRIPT'
   );
UPDATE dataset_versions v SET lecture_summary = NULL, summary_transcript_version_id = NULL
WHERE v.summary_transcript_version_id IS NOT NULL
   OR EXISTS (
     SELECT 1 FROM dataset_version_chunks d JOIN lecture_qna_chunks c ON c.id = d.chunk_id
     WHERE d.version_id = v.id AND c.material_kind = 'TRANSCRIPT'
   );

-- Remove legacy transcript memberships from dataset snapshots. Retain the
-- underlying chunks for any earlier chat citations and historical references.
DELETE FROM dataset_version_chunks d USING dataset_versions v, lecture_qna_chunks c
WHERE v.id = d.version_id AND v.material_kind = 'DATASET'
  AND c.id = d.chunk_id AND c.material_kind = 'TRANSCRIPT';

UPDATE lectures
SET active_transcript_version_id = NULL,
    status = CASE WHEN active_version_id IS NULL AND status = 'READY' THEN 'NO_DATASET' ELSE status END
WHERE active_transcript_version_id IS NOT NULL OR EXISTS (
  SELECT 1 FROM lecture_transcripts t WHERE t.lecture_id = lectures.id
);

UPDATE dataset_versions SET status = 'ARCHIVED'
WHERE material_kind = 'TRANSCRIPT' AND status IN ('ACTIVE', 'SUPERSEDED');

UPDATE dataset_versions SET status = 'FAILED', last_error = 'Upload the transcript from the Lecture Transcript panel.'
WHERE material_kind = 'TRANSCRIPT' AND status IN ('BUILDING', 'READY_TO_ACTIVATE');
