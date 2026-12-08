-- Rollback: DROP INDEX uq_rag_memory_shared_lecture; ALTER TABLE rag_answer_memory DROP COLUMN lecture_shared;
ALTER TABLE rag_answer_memory ADD COLUMN IF NOT EXISTS lecture_shared BOOLEAN NOT NULL DEFAULT FALSE;
CREATE UNIQUE INDEX IF NOT EXISTS uq_rag_memory_shared_lecture
  ON rag_answer_memory (lecture_id, dataset_version_id, embedding_model_version, answer_prompt_version, normalized_query)
  WHERE lecture_shared AND dataset_version_id IS NOT NULL AND transcript_version_id IS NULL;
