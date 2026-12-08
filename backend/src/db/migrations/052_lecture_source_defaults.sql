-- Existing installations still have a non-null legacy column. The default
-- allows application inserts to omit it without altering existing rows.
-- Rollback: ALTER TABLE lectures ALTER COLUMN youtube_url DROP DEFAULT;
ALTER TABLE lectures ALTER COLUMN youtube_url SET DEFAULT '';
