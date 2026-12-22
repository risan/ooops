-- When the issue was last resolved: events from clients that started before
-- it come from old code and do not reopen the issue.
ALTER TABLE issues ADD COLUMN resolved_at INTEGER;

-- A random mark while the issue waits for an alert email. It is part of the
-- issue, so it cannot outlive it, and the partial index holds waiting issues
-- only: finding them costs no scan and other upserts write no index row.
ALTER TABLE issues ADD COLUMN alert TEXT;
CREATE INDEX issues_alert ON issues (alert) WHERE alert IS NOT NULL;

ALTER TABLE cleanup_state ADD COLUMN last_alert_at INTEGER NOT NULL DEFAULT 0;
