-- The host of a project's website, such as shop.example.com, or '' without one.
-- Only the dashboard and MCP show it.
ALTER TABLE projects ADD COLUMN address TEXT NOT NULL DEFAULT '';
