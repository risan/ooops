-- An old Worker still increments count during rollout or rollback. Only
-- events positively classified by a new writer can count as bot traffic.
ALTER TABLE issues ADD COLUMN bot_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE issues ADD COLUMN traffic INTEGER GENERATED ALWAYS AS
  (CASE WHEN bot_count = 0 THEN 2 WHEN bot_count = count THEN 1 ELSE 3 END) VIRTUAL;
ALTER TABLE issues ADD COLUMN first_release TEXT;
ALTER TABLE issues ADD COLUMN regressed_at INTEGER;
ALTER TABLE issues ADD COLUMN fix_ref TEXT;

-- Old clients sent the user agent in samples. Only classify as bot-only
-- when all known events are represented by a matching sample.
WITH agents AS (
  SELECT issue_id, lower(substr(json_extract(data, '$.user_agent'), 1, 300)) AS ua
  FROM samples WHERE CASE WHEN json_valid(data) THEN json_type(data, '$.user_agent') = 'text' ELSE 0 END
), bots AS (
  SELECT issue_id, count(*) AS hits FROM agents
  WHERE ua LIKE '%bot%' OR ua LIKE '%spider%' OR ua LIKE '%crawler%'
     OR ua LIKE '%headlesschrome%' OR ua LIKE '%lighthouse%' OR ua LIKE '%facebookexternalhit%'
  GROUP BY issue_id
)
UPDATE issues SET bot_count = bots.hits
FROM bots WHERE issues.id = bots.issue_id;

-- Samples rotate, so the earliest release still recorded may postdate the issue.
UPDATE issues SET first_release = COALESCE(
  (SELECT release FROM samples WHERE issue_id = issues.id AND release IS NOT NULL ORDER BY ts, slot LIMIT 1),
  last_release
) WHERE last_release IS NOT NULL OR EXISTS (
  SELECT 1 FROM samples WHERE issue_id = issues.id AND release IS NOT NULL
);

CREATE TABLE source_maps (
  project_id INTEGER NOT NULL,
  release TEXT NOT NULL,
  asset TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (project_id, release, asset)
) WITHOUT ROWID;
