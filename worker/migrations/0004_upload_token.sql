-- SHA-256 of the project's source map upload token, or NULL without one. No
-- index: there are few projects, and an index adds a write to each change.
ALTER TABLE projects ADD COLUMN upload_token_hash TEXT;
