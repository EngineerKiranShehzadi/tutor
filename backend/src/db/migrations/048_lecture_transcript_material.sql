ALTER TABLE lecture_qna_chunks
  ADD COLUMN material_kind TEXT NOT NULL DEFAULT 'DATASET'
  CHECK (material_kind IN ('DATASET', 'TRANSCRIPT'));

-- Earlier subtitle uploads used the source filename and exact timestamps in
-- the excerpt label. Match that label so timestamped Q&A sheets stay datasets.
UPDATE lecture_qna_chunks
SET material_kind = 'TRANSCRIPT'
WHERE question ~* '^Source excerpt: .+[.](txt|srt|vtt) [|] '
  AND start_time ~ '^[0-9]{2,3}:[0-9]{2}:[0-9]{2}[.][0-9]{3}$'
  AND regexp_replace(question, ' [|] Part [0-9]+$', '') LIKE
      '% | ' || start_time || COALESCE(' - ' || end_time, '');

ALTER TABLE lectures
  ADD COLUMN transcript_s3_bucket TEXT,
  ADD COLUMN transcript_s3_key TEXT,
  ADD COLUMN transcript_original_filename TEXT;
