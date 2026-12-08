-- Rollback: DROP TABLE rag_clarification_checkpoints;
CREATE TABLE IF NOT EXISTS rag_clarification_checkpoints (
  session_id INT PRIMARY KEY REFERENCES chat_sessions(id) ON DELETE CASCADE,
  snapshot JSONB,
  snapshot_expires_at TIMESTAMPTZ,
  lease_token UUID,
  lease_expires_at TIMESTAMPTZ
);
