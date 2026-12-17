ALTER TABLE chat_history
  ADD COLUMN IF NOT EXISTS answer_feedback TEXT
  CHECK (answer_feedback IN ('THUMBS_UP', 'THUMBS_DOWN'));
