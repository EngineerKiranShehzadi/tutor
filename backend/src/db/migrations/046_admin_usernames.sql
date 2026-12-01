ALTER TABLE users
  ADD COLUMN IF NOT EXISTS admin_username TEXT
  CONSTRAINT users_admin_username_format
  CHECK (admin_username ~ '^[a-z0-9][a-z0-9_-]{2,63}$');

CREATE UNIQUE INDEX IF NOT EXISTS users_admin_username_key
  ON users (admin_username) WHERE admin_username IS NOT NULL;

CREATE OR REPLACE FUNCTION assign_admin_username() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.role = 'ADMIN' AND NEW.admin_username IS NULL THEN
    NEW.admin_username := 'admin-' || NEW.id::text;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS users_assign_admin_username ON users;
CREATE TRIGGER users_assign_admin_username
  BEFORE INSERT OR UPDATE OF role, admin_username ON users
  FOR EACH ROW EXECUTE FUNCTION assign_admin_username();

UPDATE users
  SET admin_username = 'admin-' || id::text
  WHERE role = 'ADMIN' AND admin_username IS NULL;
