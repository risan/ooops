# Limits and the Cloudflare free plan

The Free plan allows **100,000 rows written** and **5,000,000 rows read** per
day per account, 5 GB storage per account and **500 MB per database**. After
a daily limit D1 fails every query on the account until 00:00 UTC. Workers
Free allows 100,000 requests per day and 10 ms CPU per request.

Ooops! is built around writing few rows:

- **Grouping on the device.** The client computes a fingerprint (level, error
  type and the top 5 stack frames: function and file name, without line,
  column or build hash; for a minified stack without minified names but
  [with the message](client.md#client-behavior); with no frames, the level and the message with
  numbers, UUIDs and hex ids replaced). Repeats between flushes are sent once
  with a count.
- **One row per issue.** Repeats add to `count`; there is no row per event.
- **Few samples.** At most 3 per issue, in slots reused in a circle, and only
  when the issue is new, when it comes back after being resolved, or when the
  last sample is over an hour old.
- **Few indexes.** Every index entry a write touches is one more row written,
  so the schema has only the keys writes need. There is no index on
  `last_seen` or `count`; the dashboard sorts without one.
- **One write batch per request.** The Worker reads what it needs in one
  batch, decides, and writes in one batch (a transaction). Rejected requests
  write nothing.

## Budget math

Rows written by one ingest request with `n` distinct fingerprints:

| Per item | Rows |
|---|---|
| Known issue, no new sample | 2 (issue upsert, daily count) |
| Known issue, hourly sample | 3 |
| New issue | 4 (issue row + its unique index entry, sample, daily count) |
| Issue waiting for an alert email | +1 (its alert index entry), and 2 when the email is sent |
| Known issue that [grows](alerts.md#growing-issues) | +3 at most, once a day |
| Per request | +1 (the usage counter), +1 more when it creates issues (the project's issue count) |

A report of a [scheduled job](jobs.md) is a request of its own, with 2 rows in total.

So about **2 to 5 rows per item**, plus one per request. An "item" is one
fingerprint in one batch: an error that fires 10,000 times in one open tab is
still one item per 30-second flush, about 2,880 items a day for that tab.

With the default `DAILY_WRITE_BUDGET` of **50,000** (half the account's daily
allowance, leaving the rest for your other D1 apps) and about 3 rows per
item, Ooops! takes roughly **16,000 items a day** across all projects. The
default per-project cap of 5,000 items a day (about 15,000 rows) lets three
projects run at their cap at once.

These guards protect the account. They are thresholds, not exact limits: usage is
checked before a batch is written, so the last batch, or batches that arrive at
the same moment, can go a little over. Changes you make in the dashboard count
toward the budget but are not stopped by it, except project deletes. No guard
stops the requests themselves, and each one counts toward the Workers limit.

| Guard | Default | When it trips |
|---|---|---|
| `daily_item_cap` per project | 5,000 items/day | A batch that would cross it is rejected whole with `429`. Items dropped by the two caps below count toward it, so a flood of new fingerprints stays bounded. |
| `daily_new_issue_cap` per project | 200 new issues/day | Items that would create more issues are dropped and counted in `dropped`. |
| `max_issues` per project | 2,000 issues | Same as above. |
| Counts-only mode | 80% of the budget | Issues are still created and counted, but without samples and daily rows (1 to 3 rows per item). |
| `DAILY_WRITE_BUDGET` | 50,000 rows/day | Ingest answers `429` until 00:00 UTC. |
| `STORAGE_SOFT_BYTES` | 400,000,000 | Counts-only, and no new issues. The size is checked after a write and remembered for 10 minutes, so a few more can still get in. |
| D1 "daily limit exceeded" errors | | `429` until 00:00 UTC. |

The new-issue caps count with two counters: the day's new issues in the
usage row and the project's `issue_count`. Two batches that arrive at the
same moment with the same new fingerprint each count it, although only one
issue is created, so both counters can run high. Batches that arrive at the
same moment with different new fingerprints can go over a cap. The
03:00 UTC cleanup recomputes `issue_count` from the issues table; the day's
counter resets at 00:00 UTC.

Every `429` for sent errors has `Retry-After` (seconds until 00:00 UTC for the caps and the
budget). The client stops sending until then and keeps counting in memory.
Once a project is over its cap or the budget is used up, the Worker can
answer later requests from memory. Each running copy of the Worker has its own
memory, and it keeps a project's key for one minute. After that, a request reads
D1 again. Rows written are estimated
per request (the estimate errs high and is checked against D1's own
`rows_written` in the tests); admin actions and the cleanup cron add their
exact counts.

The one cron trigger runs every 5 minutes (`*/5 * * * *`) for
[alerts](alerts.md). Cleanup runs **hourly**, at minute 0. Each run
writes at most `CLEANUP_MAX_ROWS` (5,000) rows, and never past 90% of the
day's budget: it keeps 10% in reserve for ingest and does nothing once only
the reserve is left. Its writes count toward the budget.

- The **03:00 UTC run** does everything: issues past `ISSUE_RETENTION_DAYS`,
  issues left behind by deleted projects, the per-project issue count
  recompute, daily and usage rows past `RETENTION_DAYS`, and
  [old source maps](../SOURCEMAPS.md).
- If a run or a project delete runs out of room, or a source map is refused
  because the store is full, it sets a one-row **backlog** flag. The **other hourly runs** read only that flag (1 row read)
  and stop when it is clear. While it is set they remove issues of deleted
  projects, old daily rows and old source maps within their room, and they
  clear it once nothing is left.

At the defaults a backlog clears at up to 5,000 rows an hour while the budget
allows. In steady state the 03:00 run is the only one that works, and it
removes only what expired that day (about one daily row per active issue).

Project deletes from the dashboard work the same way: each call writes at
most 5,000 rows and never past the budget. When today's budget runs out
partway, the call returns `{"done": false, "retry_after": n}`. The project
itself is already gone, and the hourly cleanup removes its remaining issues
after 00:00 UTC. When the budget is used up before the call starts, nothing
is deleted: the call returns `429` with `retry_after`, and the dashboard says
to try again after 00:00 UTC.

**Reads.** Every ingest batch makes one read batch: the day's usage rows (one
per project), its issues by key, and the project's row, so tens of rows. The
write batch reads up to 8 daily rows of each issue to see
[whether it grows](alerts.md#growing-issues): up to a few hundred rows. The
new-issue caps need no scan: the day's new issues are counted in the usage
row (by server time, so a client's timestamps cannot dodge the cap) and the
project row keeps its issue count. The issue list reads the selected
project's issues four times: for the page, for counts by status and for the names
of the environments and of the releases. **All projects** covers all live projects in those queries. For a
large workspace, select one project to reduce D1 reads.

The cleanup is the biggest reader. With N issues in the database, the 03:00
run reads about 7N rows: one scan for retention, one scan plus a project
lookup per issue for the deleted-project sweep, two index counts per project
for the recompute, and one key seek per issue for old daily rows. At 20,000
issues that is about 140,000 reads, under 3% of the 5,000,000 daily reads.
A backlog hour reads about 4N rows (the deleted-project sweep and the old
daily rows), plus about N more for each extra chunk of 200 issues it
deletes: about 80,000 to 200,000 reads an hour at 20,000 issues. A backlog
that lasts all day at that size could use a large share of the read limit,
so keep `CLEANUP_MAX_ROWS` near the default: backlogs then clear within
hours. Hourly runs with no backlog read 1 row each, 23 rows a day. An alert
run with nothing to send makes one index lookup.

**Requests.** By default each client sends its errors every 30 seconds while it
has any, so a tab that errors all day costs about 2,880 requests. A batch of more
than 50 different errors or 60 KB is split into more requests.
The Workers Free plan allows 100,000 a day across all your Workers.

## Storage math (500 MB per database)

| Per issue | Size |
|---|---|
| Issue row (message up to 1,000 characters) | up to about 1.3 KB |
| Environment names (up to 10) | usually under 0.1 KB, at most 12 KB |
| Samples (3 x up to 8 KB) | up to 24 KB |
| Daily rows (30 x about 20 bytes) | about 0.6 KB |

With short environment names, the worst case is about **26 KB per issue**, so a project at its 2,000-issue limit
with full samples takes about 52 MB; with typical 2 to 3 KB samples, about
10 MB. At `STORAGE_SOFT_BYTES` (400 MB, read from D1 after each write) the
running copy of the Worker that saw this goes counts-only and creates no issues for
10 minutes. Then the next write checks the size again. Daily rows older than
`RETENTION_DAYS` (30) and issues not seen for `ISSUE_RETENTION_DAYS` (90), unless ignored until a later day, are
deleted by the daily cleanup. When there is more to delete than one run can do,
old issues wait for the next day.
