# Dashboard

Issues and Analytics share the project selection. Search by project name,
choose **All projects**, or clear the current selection with ×. Status counts
reflect the project, traffic, level and submitted text search across all pages.
Select a project row under Projects to manage its limits, ingest key and
source map upload token.

## Client versions

The project list marks a project whose app sends errors with an old client. The version is
the newest one that sent something in the last `RETENTION_DAYS` (30), so a tab that is still open
does not matter. A project without errors and [job reports](jobs.md) in that time shows none.

## Work through issues

Tick issues in the list, or the box at the top for the whole page, to resolve,
ignore or reopen them together. **Ignore** offers a time or a number of events,
after which the issue [opens again](alerts.md#ignored-issues).

**Resolve in next release** is for a fix that is
[not live yet](alerts.md#resolved-in-the-next-release).

**Page visits** says in how many opened pages an issue happened, so one tab with a loop counts once.
It counts pages, not people: opening the next page of a site is a new visit. It needs client
0.6.0, and errors of a server have none. For an older issue the number starts later than its events, and the issue
page says when.

On an issue page, **Linked fix** holds the pull request, issue or commit that fixes
it. Paste its GitHub address; the link then opens it.

## Analytics

The dashboard's Analytics view summarizes retained events over **7 or 30 UTC
days**, including today, across all projects or one selected project. It
shows daily counts, error/warning/info totals, active/open/new issue counts,
and the top 10 issues ranked by events in the selected window. Today is
partial; missing days display zero.

Analytics reads existing `issue_daily` counters and adds **no ingest writes
or schema changes**. Opening the view performs admin reads. Counts describe
retained data, not lifetime totals: deleted projects/issues are excluded,
retention removes older days, and events ingested in counts-only mode do not
update daily counters. The Usage view remains the place to inspect D1 costs.
