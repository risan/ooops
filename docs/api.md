# API

Ingest (CORS open, `Access-Control-Allow-Origin: *`):

```
POST /api/ingest?key=<32 hex chars>     Content-Type: text/plain
{ "release": "1.2.3", "environment": "production", "sdk": "ooops-js/0.7.0",
  "age": 30000,
  "items": [{ "fp": "9f2c4a1e0b7d3c55", "level": "error", "type": "TypeError",
              "message": "x is undefined", "count": 12, "visits": 1,
              "first_ts": 1766224800000, "last_ts": 1766224830000,
              "sample": { "stack": "...", "url": "...", "user_agent": "...", "tags": {}, "extra": {} } }] }
-> 202 {"accepted": n}   (plus "dropped" when new-issue caps dropped items)
```

`age` is optional: milliseconds since the page or process started. `visits` is optional too, from 0
to `count`: how many page visits had their first event of this kind in this batch. `sdk` tells the
[client version](dashboard.md#client-versions).

A run of a [scheduled job](jobs.md) goes to the same address, with `job` in place of `items`:

```
{ "environment": "production", "sdk": "ooops-js/0.7.0", "job": { "name": "daily digest", "every": 1440 } }
-> 202 {"accepted": 1}   (0 from an environment that sends no emails)
```

`every` is 5 to 44640 minutes, and a name has 1 to 100 characters. `409` when the project has 20 other jobs.

`401` unknown key, `413` body over 64 KB, `400` bad JSON or fields (more than
50 items, `fp` not 8 to 64 hex characters, bad `level`, bad `visits`, `count` not an
integer from 1 to 1,000,000), `429` caps or budget, with `Retry-After`.

Source map upload for builds (no CORS, a project's upload token):

```
PUT /api/source-maps                    Authorization: Bearer ooops_<64 hex chars>
{ "release": "1.2.3", "asset": "/js/app.js", "map": {...} }   -> {"ok": true}
```

The token decides the project. `401` missing or wrong token, `400` invalid
release, asset or map, `409` a different map is already stored, `413` map too
large, `429` over a map, storage or write limit.

Auth mode (behind Access in production):

```
GET /api/auth                         -> {"mode":"access"} or {"mode":"password"} locally
```

Admin (verified Access JWT in production; local session cookie in password
mode; writes need a same-origin `Origin`):

```
POST   /api/login {password}            POST /api/logout   (local password mode only)
GET    /api/admin/me
GET    /api/admin/projects               POST /api/admin/projects {name, address?, daily_item_cap?, daily_new_issue_cap?, max_issues?}
PATCH  /api/admin/projects/:id {name?, address?, daily_item_cap?, daily_new_issue_cap?, max_issues?, alert_environments?: [up to 10 names]} or {rotate_key: true}
PATCH  /api/admin/projects/:id {create_upload_token: true} or {rotate_upload_token: true} -> project with upload_token, shown once; or {revoke_upload_token: true}
       create gives 409 when there is a token already
DELETE /api/admin/projects/:id           -> {done}; repeat until done is true; {done:false, retry_after} when today's budget is used up
GET    /api/admin/issues?project_id=<id|all>&status=&level=&bots=all|hide|only&environment=&release=&regressions=1&q=&sort=last_seen|count|visits&limit=1..100&offset=
GET    /api/admin/issues/:id             -> issue (has_releases tells whether next_release is possible), samples, last 30 days of counts
PATCH  /api/admin/issues/:id {status: open|resolved|ignored, ignore_days?, ignore_events?, next_release?: true} or {fix_ref: string|null}
PATCH  /api/admin/issues     {ids: [1..100 ids], status, ignore_days?, ignore_events?, next_release?: true} -> {changed}; unknown ids are skipped
PUT    /api/admin/source-maps {project_id, release, asset, map}
POST   /api/admin/source-maps {project_id, release, asset} -> {map: string|null}
DELETE /api/admin/issues/:id
GET    /api/admin/usage
GET    /api/admin/jobs                   -> jobs with every, last_at, due_at and late
DELETE /api/admin/jobs?project_id=&name=
GET    /api/admin/analytics?days=7|30&project_id=<optional id>
```

The issue list returns `issues` with project names and IDs, the matching
`total`, and per-status `counts` before the status filter and pagination.
For the filters, `environments` holds up to 20 names, the most common first, and
`releases` up to 20, roughly the newest first: their order comes from the first and
last time of the issues that show them. `release` matches the first or the latest
release of an issue. `regressions=1` keeps issues that came back after they were
resolved.

`ignore_days` (1 to 365) and `ignore_events` (1 to 1,000,000) only go with the
status `ignored`; without them the issue stays ignored. See
[ignored issues](alerts.md#ignored-issues). `next_release` only goes with `resolved`, and gives `409`
in a project without releases: see [resolved in the next release](alerts.md#resolved-in-the-next-release).
An issue shows the newest release of that moment as `resolved_after`. `fix_ref` is a commit SHA,
`owner/repo#123` or `owner/repo@sha`, and `null` removes it.

Analytics defaults to 30 days. Its response contains `today` (UTC day
number), `days`, `project_id`, `totals`, zero-filled `daily` counts, `levels`,
and `top_issues`. Invalid days or project IDs return `400`.
