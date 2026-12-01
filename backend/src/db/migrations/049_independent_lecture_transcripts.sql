ALTER TABLE dataset_versions ADD COLUMN material_kind TEXT NOT NULL DEFAULT 'DATASET'
  CHECK (material_kind IN ('DATASET', 'TRANSCRIPT'));
ALTER TABLE dataset_versions DROP CONSTRAINT dataset_versions_lecture_id_version_no_key;
ALTER TABLE dataset_versions ADD UNIQUE (lecture_id, material_kind, version_no);
DROP INDEX uniq_dataset_versions_active;
CREATE UNIQUE INDEX uniq_dataset_versions_active ON dataset_versions (lecture_id, material_kind)
  WHERE status = 'ACTIVE';

ALTER TABLE lectures ADD COLUMN active_transcript_version_id INT REFERENCES dataset_versions(id) ON DELETE SET NULL;
ALTER TABLE rag_answer_memory ADD COLUMN transcript_version_id INT REFERENCES dataset_versions(id) ON DELETE CASCADE;
DROP INDEX uniq_rag_memory_version_key;
CREATE UNIQUE INDEX uniq_rag_memory_version_key ON rag_answer_memory
  (student_id, lecture_id, normalized_query, dataset_version_id, transcript_version_id, embedding_model_version, answer_prompt_version)
  NULLS NOT DISTINCT WHERE dataset_version_id IS NOT NULL OR transcript_version_id IS NOT NULL;
CREATE INDEX idx_rag_memory_transcript_version ON rag_answer_memory (transcript_version_id)
  WHERE transcript_version_id IS NOT NULL;
ALTER TABLE dataset_versions ADD COLUMN summary_transcript_version_id INT;

-- Keep the currently published transcript, including older uploads that
-- carried it inside a dataset version. Reuse the true dataset version when
-- its membership still matches the dataset being served.
DO $$
DECLARE
  source RECORD;
  matching_dataset INT;
  transcript_id INT;
BEGIN
  FOR source IN
    SELECT v.* FROM lectures l JOIN dataset_versions v ON v.id = l.active_version_id
    WHERE EXISTS (
      SELECT 1 FROM dataset_version_chunks d JOIN lecture_qna_chunks c ON c.id = d.chunk_id
      WHERE d.version_id = v.id AND c.material_kind = 'TRANSCRIPT'
    )
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM dataset_version_chunks d JOIN lecture_qna_chunks c ON c.id = d.chunk_id
      WHERE d.version_id = source.id AND c.material_kind = 'DATASET'
    ) THEN
      UPDATE dataset_versions SET material_kind = 'TRANSCRIPT' WHERE id = source.id;
      UPDATE lectures SET active_version_id = NULL, active_transcript_version_id = source.id WHERE id = source.lecture_id;
      CONTINUE;
    END IF;

    matching_dataset := NULL;
    IF source.stats->>'materialKind' = 'TRANSCRIPT' THEN
      SELECT v.id INTO matching_dataset FROM dataset_versions v
      WHERE v.lecture_id = source.lecture_id AND v.status = 'SUPERSEDED'
        AND v.stats->>'materialKind' IS DISTINCT FROM 'TRANSCRIPT'
        AND ARRAY(
          SELECT d.chunk_id FROM dataset_version_chunks d JOIN lecture_qna_chunks c ON c.id = d.chunk_id
          WHERE d.version_id = v.id AND c.material_kind = 'DATASET' ORDER BY d.chunk_id
        ) = ARRAY(
          SELECT d.chunk_id FROM dataset_version_chunks d JOIN lecture_qna_chunks c ON c.id = d.chunk_id
          WHERE d.version_id = source.id AND c.material_kind = 'DATASET' ORDER BY d.chunk_id
        )
      ORDER BY v.updated_at DESC, v.id DESC LIMIT 1;
    END IF;
    IF matching_dataset IS NOT NULL THEN
      UPDATE dataset_versions SET material_kind = 'TRANSCRIPT' WHERE id = source.id;
      UPDATE dataset_versions SET status = 'ACTIVE' WHERE id = matching_dataset;
      UPDATE lectures SET active_version_id = matching_dataset, active_transcript_version_id = source.id
      WHERE id = source.lecture_id;
      CONTINUE;
    END IF;

    INSERT INTO dataset_versions
      (lecture_id, material_kind, version_no, status, mode, source_filename, embedding_model_version,
       chunking_config_version, activated_at)
    SELECT source.lecture_id, 'TRANSCRIPT', COALESCE(MAX(v.version_no), 0) + 1, 'ACTIVE', 'REPLACE',
           l.transcript_original_filename, source.embedding_model_version, source.chunking_config_version, source.activated_at
    FROM lectures l LEFT JOIN dataset_versions v ON v.lecture_id = l.id
    WHERE l.id = source.lecture_id GROUP BY l.transcript_original_filename
    RETURNING id INTO transcript_id;
    INSERT INTO dataset_version_chunks (version_id, chunk_id, qa_id, chunk_index)
    SELECT transcript_id, d.chunk_id, d.qa_id, d.chunk_index
    FROM dataset_version_chunks d JOIN lecture_qna_chunks c ON c.id = d.chunk_id
    WHERE d.version_id = source.id AND c.material_kind = 'TRANSCRIPT';
    PERFORM finalize_dataset_chunk_families(transcript_id);
    UPDATE lectures SET active_transcript_version_id = transcript_id WHERE id = source.lecture_id;
  END LOOP;
END $$;

UPDATE dataset_versions SET material_kind = 'TRANSCRIPT'
WHERE status <> 'ACTIVE' AND stats->>'materialKind' = 'TRANSCRIPT';

-- The selected dataset is combined with the lecture's shared transcript.
-- NULL selects the active source and 0 pins the absence of that source.
CREATE FUNCTION lecture_material_chunks(lecture INT, dataset INT DEFAULT NULL, transcript INT DEFAULT NULL)
RETURNS TABLE (version_id INT, chunk_id INT, qa_id TEXT, chunk_index INT)
LANGUAGE sql STABLE AS $$
  SELECT d.version_id, d.chunk_id, d.qa_id, d.chunk_index
  FROM lectures l
  JOIN dataset_version_chunks d ON d.version_id IN (
    COALESCE(dataset, l.active_version_id), COALESCE(transcript, l.active_transcript_version_id)
  )
  JOIN dataset_versions v ON v.id = d.version_id AND v.lecture_id = l.id
  JOIN lecture_qna_chunks c ON c.id = d.chunk_id AND c.material_kind = v.material_kind
  WHERE l.id = lecture
    AND ((v.material_kind = 'DATASET' AND d.version_id = COALESCE(dataset, l.active_version_id))
      OR (v.material_kind = 'TRANSCRIPT' AND d.version_id = COALESCE(transcript, l.active_transcript_version_id)))
$$;
