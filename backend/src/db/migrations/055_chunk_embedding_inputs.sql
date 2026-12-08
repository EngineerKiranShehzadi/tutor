-- Rollback: ALTER TABLE lecture_qna_chunks DROP COLUMN embedding_input, DROP COLUMN source_locator;
ALTER TABLE lecture_qna_chunks
  ADD COLUMN IF NOT EXISTS embedding_input TEXT,
  ADD COLUMN IF NOT EXISTS source_locator TEXT;
