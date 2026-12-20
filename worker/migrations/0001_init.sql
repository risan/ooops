-- Every index entry a write touches costs one more D1 "row written", so the
-- schema keeps indexes to the keys the writes already need.

-- AUTOINCREMENT so a deleted project's id is never given to a new one: its
-- usage rows and any issues not yet swept must not move to another project.
-- It costs one extra write per project created, which is rare.
CREATE TABLE projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL UNIQUE,
  daily_item_cap INTEGER NOT NULL DEFAULT 5000,
  daily_new_issue_cap INTEGER NOT NULL DEFAULT 200,
  max_issues INTEGER NOT NULL DEFAULT 2000,
  -- Kept by ingest and deletes so the max_issues check needs no COUNT scan;
  -- the 03:00 UTC cron recomputes it to undo drift from concurrent upserts.
  issue_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE issues (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  level TEXT NOT NULL,
  type TEXT,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  count INTEGER NOT NULL,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  last_release TEXT,
  sample_seq INTEGER NOT NULL DEFAULT 0,
  last_sample_at INTEGER NOT NULL DEFAULT 0,
  UNIQUE (project_id, fingerprint)
);

-- No index on last_seen: it changes on every upsert. Dashboard lists read
-- the project's issues through the UNIQUE index prefix and sort in memory;
-- reads are cheap (5M/day), writes are not.

CREATE TABLE samples (
  issue_id INTEGER NOT NULL,
  slot INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  release TEXT,
  environment TEXT,
  data TEXT NOT NULL,
  PRIMARY KEY (issue_id, slot)
) WITHOUT ROWID;

-- day = days since 1970-01-01 UTC
CREATE TABLE issue_daily (
  issue_id INTEGER NOT NULL,
  day INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (issue_id, day)
) WITHOUT ROWID;

-- project_id 0 = system (admin actions, cleanup)
CREATE TABLE usage_daily (
  day INTEGER NOT NULL,
  project_id INTEGER NOT NULL,
  rows_written INTEGER NOT NULL DEFAULT 0,
  items INTEGER NOT NULL DEFAULT 0,
  dropped INTEGER NOT NULL DEFAULT 0,
  -- Issues created that day (server time), for daily_new_issue_cap.
  new_issues INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, project_id)
) WITHOUT ROWID;

-- One row: 1 while a cleanup run or a project delete has left work behind.
-- An hourly cron run with no backlog reads only this row.
CREATE TABLE cleanup_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  backlog INTEGER NOT NULL DEFAULT 0
);

INSERT INTO cleanup_state (id, backlog) VALUES (1, 0);
