-- An ignored issue can come back by itself: with the first event after
-- ignore_until, or with the event that brings its count to ignore_count. Both
-- are NULL when it stays ignored. ignore_ended_at: when that last happened.
ALTER TABLE issues ADD COLUMN ignore_until INTEGER;
ALTER TABLE issues ADD COLUMN ignore_count INTEGER;
ALTER TABLE issues ADD COLUMN ignore_ended_at INTEGER;
