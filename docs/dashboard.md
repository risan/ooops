# Dashboard

Issues and Analytics share the project selection. Search by project name,
choose **All projects**, or clear the current selection with ×. Status counts
reflect the project, traffic, level and submitted text search across all pages.
Select a project row under Projects to manage its limits, ingest key and
source map upload token.

## Work through issues

Tick issues in the list, or the box at the top for the whole page, to resolve,
ignore or reopen them together. **Ignore** offers a time or a number of events,
after which the issue [opens again](alerts.md#ignored-issues).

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
