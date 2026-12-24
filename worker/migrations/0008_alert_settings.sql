-- The environments whose events send emails, as a JSON array. Empty means all.
ALTER TABLE projects ADD COLUMN alert_environments TEXT NOT NULL DEFAULT '[]';

-- 1 while an issue is new or came back without an email, because it was only
-- seen in other environments: its next event in a chosen one sends it.
ALTER TABLE issues ADD COLUMN quiet INTEGER NOT NULL DEFAULT 0;

-- The emails about Ooops! itself, as JSON: the UTC day, the problems sent on
-- that day, and until when a run that has not finished keeps others out.
ALTER TABLE cleanup_state ADD COLUMN trouble TEXT NOT NULL DEFAULT '{}';
