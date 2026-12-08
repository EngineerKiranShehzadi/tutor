-- Run after schema.sql and migrate.sql, BEFORE migration 022, on a throwaway PG.
-- The fixture represents the legacy institute lecture set before course migration.
INSERT INTO lectures (title, youtube_url, status)
VALUES
 ('Introductory Lecture','','READY'),
 ('Lecture 1','','READY'),
 ('Lecture 2','','READY'),
 ('Lecture 3','','READY'),
 ('Lecture 4','','READY'),
 ('Lecture 5','','READY'),
 ('Lecture 6','','READY');
