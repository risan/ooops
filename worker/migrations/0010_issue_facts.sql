-- Page visits in which an issue happened, or NULL while no client has counted
-- them. visits_since: from when on, because older events have no such number.
ALTER TABLE issues ADD COLUMN visits INTEGER;
ALTER TABLE issues ADD COLUMN visits_since INTEGER;

-- For an issue resolved in the next release: the releases known at that moment,
-- as a JSON array with the newest first. Their events do not reopen the issue.
ALTER TABLE issues ADD COLUMN resolved_releases TEXT;

-- The newest client that sent something that day: 1.2.3 is 1002003. On the usage
-- row, because ingest writes that row anyway.
ALTER TABLE usage_daily ADD COLUMN client INTEGER;
