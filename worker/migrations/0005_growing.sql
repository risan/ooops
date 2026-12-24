-- When the issue last got an alert because it suddenly had many more events.
-- It limits these alerts to one a day, and tells the email why it waits.
ALTER TABLE issues ADD COLUMN grown_at INTEGER;
