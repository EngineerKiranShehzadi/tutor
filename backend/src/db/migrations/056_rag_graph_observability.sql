-- Rollback: remove the four graph observability columns from rag_request_log.
ALTER TABLE rag_request_log
  ADD COLUMN IF NOT EXISTS retrieval_attempt_count INTEGER,
  ADD COLUMN IF NOT EXISTS retrieval_candidate_count INTEGER,
  ADD COLUMN IF NOT EXISTS answer_revision_count INTEGER,
  ADD COLUMN IF NOT EXISTS answer_verification_decision TEXT;
