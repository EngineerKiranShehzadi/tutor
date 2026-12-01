-- An older uploader could set active_version_id to a transcript build.
-- Restore the latest published dataset that still has its original rows.
DO $$
DECLARE
  lecture RECORD;
  restored INT;
BEGIN
  FOR lecture IN
    SELECT l.id FROM lectures l JOIN dataset_versions v ON v.id = l.active_version_id
    WHERE v.material_kind = 'TRANSCRIPT'
    ORDER BY l.id FOR UPDATE OF l
  LOOP
    SELECT v.id INTO restored
    FROM dataset_versions v
    WHERE v.lecture_id = lecture.id AND v.material_kind = 'DATASET'
      AND v.status IN ('ACTIVE', 'SUPERSEDED')
      AND EXISTS (
        SELECT 1 FROM dataset_version_chunks d JOIN lecture_qna_chunks c ON c.id = d.chunk_id
        WHERE d.version_id = v.id AND c.material_kind = 'DATASET'
      )
    ORDER BY (v.status = 'ACTIVE') DESC, v.updated_at DESC, v.id DESC
    LIMIT 1;

    IF restored IS NOT NULL THEN
      UPDATE dataset_versions SET status = 'SUPERSEDED'
      WHERE lecture_id = lecture.id AND material_kind = 'DATASET' AND status = 'ACTIVE' AND id <> restored;
      UPDATE dataset_versions SET status = 'ACTIVE' WHERE id = restored;
    END IF;

    UPDATE lectures
    SET active_version_id = restored,
        status = CASE WHEN restored IS NOT NULL THEN 'READY' WHEN status = 'READY' THEN 'NO_DATASET' ELSE status END,
        updated_at = NOW()
    WHERE id = lecture.id;
  END LOOP;
END $$;
