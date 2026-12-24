-- grown_at: when the issue last got an alert because it suddenly had many more
-- events. It limits these alerts to one a day. grown_from: the events on the
-- busiest day of the week before, which the email shows.
ALTER TABLE issues ADD COLUMN grown_at INTEGER;
ALTER TABLE issues ADD COLUMN grown_from INTEGER;
