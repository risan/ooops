# Upgrade and roll back

## Upgrade

Get the new version. If a file that you changed has a conflict, keep your values
and finish the merge before you go on:

```sh
git fetch origin && git merge origin/main
```

```sh
npm ci && npm run migrate
```

Continue only when each migration shows ✅, or when there is none left to apply.
A new Worker on old tables does not work:

```sh
npm run go-live
```

It deploys and then checks the login and the public paths, also when the deploy
shows an error, because a part of it may be online already. It does not check the
database. So log in and [send a test message](../README.md#5-add-it-to-your-app)
too.

A deploy or `npm run migrate` uses the account in `instance.mjs` only. Other `cf`
commands follow `CLOUDFLARE_ACCOUNT_ID` first when it is set. With more than one
Cloudflare login, bind the right one to this folder with
`npx cf auth activate <name>`, or add `-- --profile <name>` to
`npm run migrate` and `npm run go-live`.

## Settings

Runtime limits live in `worker/cloudflare.config.ts` under `worker.env`:
`DAILY_WRITE_BUDGET`, `STORAGE_SOFT_BYTES`, `RETENTION_DAYS`,
`ISSUE_RETENTION_DAYS`, `CLEANUP_MAX_ROWS`. Per-project caps are set in the
dashboard. The dashboard provides each project's public key and client setup.

## Notes for each migration

`0011_jobs.sql` adds the table of the [scheduled jobs](jobs.md). Older Workers ignore it and refuse
the reports. So after a rollback, run this before the new Worker returns, or every job looks late. It removes the
jobs of projects that were deleted meanwhile, and lets the time of the others start again:

```sql
DELETE FROM jobs WHERE project_id NOT IN (SELECT id FROM projects);
UPDATE jobs SET due_at = unixepoch() * 1000 + (every + min(60, max(10, every / 10.0))) * 60000 WHERE quiet_until < 9000000000000000;
```

`0010_issue_facts.sql` adds the [page visits](dashboard.md#work-through-issues) and the known releases of a
[next release](alerts.md#resolved-in-the-next-release) to `issues`, the releases of each project to `projects`, and the client version to
`usage_daily`. Older Workers ignore them. With one of them, any event from a page opened after the
resolve reopens an issue. Before the new Worker returns, clear the releases, which the
old one does not maintain: `UPDATE issues SET resolved_releases = NULL WHERE resolved_releases IS NOT NULL`.

`0009_project_address.sql` adds one column to `projects` for the address of the website.
Older Workers ignore it, so a rollback needs no change. Reload a dashboard that is still
open then: the older Worker ignores a new name or address without an error.

`0008_alert_settings.sql` adds the [environments that send emails](alerts.md#which-environments-send-emails)
to `projects`, a mark on `issues` that had no email yet, and the state of the emails
about [Ooops! itself](alerts.md#when-ooops-itself-is-in-trouble). With an older Worker every
environment sends emails for new and returned issues again. An open issue that was only seen in
other environments gets no email from it. Before the new Worker returns, clear the
mark, which the old one does not maintain: `UPDATE issues SET quiet = 0 WHERE quiet = 1`.

`0007_ignore_limits.sql` adds three columns to `issues` for the
[limits of ignored issues](alerts.md#ignored-issues). Older Workers know no limits.
With one of them these issues stay ignored, "Ignore for 1 week" in a dashboard that is
still open means forever, and a changed issue keeps its old limit. So before
the new Worker returns, clear the limits, which makes these issues ignored forever:
`UPDATE issues SET ignore_until = NULL, ignore_count = NULL WHERE ignore_until IS NOT NULL OR ignore_count IS NOT NULL`.

`0006_environments.sql` adds one column to `issues` for the
[environments](client.md#environments) it was seen in, and fills it from the
stored samples: one row written per issue. Older Workers ignore it, so a rollback
needs no change. What they receive has no environment in the filter, until the
issue happens again with the new Worker.

`0005_growing.sql` adds two columns to `issues` for the last alert about
[sudden growth](alerts.md#growing-issues): its time and the events before. Older Workers ignore it, so a
rollback needs no change. An alert that still waits is then sent as a new or
returned issue.

`0004_upload_token.sql` adds one column to `projects` for the SHA-256 of the
source map upload token. Older Workers ignore it, so a rollback needs no change,
but they delete maps after 30 days again and have no upload endpoint.
To turn map uploads off, revoke the tokens or remove the `/api/source-maps`
override.

`0003_alerts.sql` adds the columns for [alerts](alerts.md) and
[resolved issues](alerts.md#resolved-issues-and-old-tabs). Before a rollback to a Worker
without alerts, set the cron back to `0 * * * *`: that Worker runs the full
cleanup on every run in the 03:00 hour. Before the new Worker returns, clear
both columns, which the old one does not maintain:
`UPDATE issues SET alert = NULL, resolved_at = NULL WHERE alert IS NOT NULL OR resolved_at IS NOT NULL`.

`0002_diagnostics.sql` adds private mapping storage, issue traffic classification,
first release, latest regression time and a fix reference. It infers prior bot
activity from retained samples. Events from older Workers count as unknown
traffic. For existing issues, first release means the earliest versioned
sample still retained, falling back to the last known release if needed.
Older history may have expired. A rollback pauses regression tracking.
Older code can still use the upgraded schema.
Verify the migration list before applying, especially on a manually initialized
database. Do not reapply the initial schema.

## If something goes wrong

Keep Access on for the whole hostname. First check that exactly these paths are
public, for all methods: `/api/health`, `/api/ingest` and `/api/source-maps`.
Never add a Bypass policy, a wildcard or a path for the dashboard's files.

To go back, deploy the previous commit. Read the notes for the migrations above
first. The tables keep their new columns.
