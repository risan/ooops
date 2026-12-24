-- Scheduled jobs that report each run which ended well. When the next report is
-- late, one email goes out.
CREATE TABLE jobs (
  project_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  -- Where the last report came from. The project can stop to watch it later.
  environment TEXT,
  -- Minutes between two runs, as the app says.
  every INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  -- From when on the next run is late.
  due_at INTEGER NOT NULL,
  -- No email before this time: 0 after a report, some minutes ahead while an email
  -- is sent, and far in the future after it.
  quiet_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, name)
) WITHOUT ROWID;
