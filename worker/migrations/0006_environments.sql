-- The environments an issue was seen in, as a JSON array. On the issue row,
-- because ingest writes that row anyway: a table would cost more rows written.
ALTER TABLE issues ADD COLUMN environments TEXT NOT NULL DEFAULT '[]';

-- Older events are only known from the samples that are still stored.
UPDATE issues SET environments = (
  SELECT json_group_array(DISTINCT environment) FROM samples WHERE issue_id = issues.id AND environment IS NOT NULL
) WHERE EXISTS (SELECT 1 FROM samples WHERE issue_id = issues.id AND environment IS NOT NULL);
