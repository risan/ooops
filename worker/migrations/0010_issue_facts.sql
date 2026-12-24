-- Page visits in which an issue happened, or NULL while no client has counted
-- them. visits_since: from when on, because older events have no such number.
-- visit_events: how many of the events came with that number.
ALTER TABLE issues ADD COLUMN visits INTEGER;
ALTER TABLE issues ADD COLUMN visits_since INTEGER;
ALTER TABLE issues ADD COLUMN visit_events INTEGER NOT NULL DEFAULT 0;

-- For an issue resolved in the next release: the releases known at that moment,
-- as a JSON array with the newest first. Their events do not reopen the issue.
ALTER TABLE issues ADD COLUMN resolved_releases TEXT;

-- The releases that sent an event, as a JSON array of [name, first time], at
-- most the 100 newest. An issue itself knows only its first and its last one.
ALTER TABLE projects ADD COLUMN releases TEXT NOT NULL DEFAULT '[]';
UPDATE projects SET releases = (
  SELECT json_group_array(json_array(name, at)) FROM (
    SELECT * FROM (
      SELECT name, MIN(at) AS at FROM (
        SELECT first_release AS name, first_seen AS at FROM issues WHERE project_id = projects.id
        UNION ALL
        SELECT last_release, last_seen FROM issues WHERE project_id = projects.id
        UNION ALL
        SELECT s.release, s.ts FROM samples s JOIN issues i ON i.id = s.issue_id WHERE i.project_id = projects.id
      ) WHERE name IS NOT NULL GROUP BY name ORDER BY at DESC LIMIT 100
    ) ORDER BY at
  )
);

-- The newest client that sent something that day: 1.2.3 is 1002003. On the usage
-- row, because ingest writes that row anyway.
ALTER TABLE usage_daily ADD COLUMN client INTEGER;
