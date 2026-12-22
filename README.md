# Ooops!

A small error tracker for personal web apps that runs entirely on the
Cloudflare Workers **Free** plan: one Worker, one D1 database, static assets
for the dashboard, and one Cron Trigger. No Durable Objects, KV writes or
Queues.

A thin JavaScript client (`ooops-client`, browser and Node 18+) groups
errors on the device, counts repeats, and sends one small batch every 30
seconds. The Worker stores one row per issue, a few samples, and a daily
count, and it guards the account's free D1 limits so a noisy app cannot use
up the quota your other D1 apps share.

```
ooops/
  worker/   the Worker: ingest API, admin API, cleanup cron
  dashboard/  Vue dashboard served by the Worker
  client/   ooops-client
  scripts/  smoke.mjs, the end-to-end check against `cf dev` or a live instance
```

## How it saves D1 writes

The Free plan allows **100,000 rows written** and **5,000,000 rows read** per
day per account, 5 GB storage per account and **500 MB per database**. After
a daily limit D1 fails every query on the account until 00:00 UTC. Workers
Free allows 100,000 requests per day and 10 ms CPU per request.

Ooops! is built around writing few rows:

- **Grouping on the device.** The client computes a fingerprint (level, error
  type and the top 5 stack frames: function and file name, without line,
  column or build hash; with no frames, the level and the message with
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

### Budget math

Rows written by one ingest request with `n` distinct fingerprints:

| Per item | Rows |
|---|---|
| Known issue, no new sample | 2 (issue upsert, daily count) |
| Known issue, hourly sample | 3 |
| New issue | 4 (issue row + its unique index entry, sample, daily count) |
| Issue waiting for an alert email | +1 (its alert index entry), and 2 when the email is sent |
| Per request | +1 (the usage counter), +1 more when it creates issues (the project's issue count) |

So about **2 to 5 rows per item**, plus one per request. An "item" is one
fingerprint in one batch: an error that fires 10,000 times in one open tab is
still one item per 30-second flush, at most 2,880 items a day for that tab.

With the default `DAILY_WRITE_BUDGET` of **50,000** (half the account's daily
allowance, leaving the rest for your other D1 apps) and about 3 rows per
item, Ooops! takes roughly **16,000 items a day** across all projects. The
default per-project cap of 5,000 items a day (about 15,000 rows) lets three
projects run at their cap at once.

What protects the account:

| Guard | Default | When it trips |
|---|---|---|
| `daily_item_cap` per project | 5,000 items/day | A batch that would cross it is rejected whole with `429`. Items dropped by the two caps below count toward it, so a flood of new fingerprints stays bounded. |
| `daily_new_issue_cap` per project | 200 new issues/day | Items that would create more issues are dropped and counted in `dropped`. |
| `max_issues` per project | 2,000 issues | Same as above. |
| Counts-only mode | 80% of the budget | Only issue counts are updated: no samples, no daily rows (1 to 3 rows per item). |
| `DAILY_WRITE_BUDGET` | 50,000 rows/day | Ingest answers `429` until 00:00 UTC. |
| `STORAGE_SOFT_BYTES` | 400,000,000 | Counts-only, and no new issues. |
| D1 "daily limit exceeded" errors | | `429` until 00:00 UTC. |

The new-issue caps count with two counters: the day's new issues in the
usage row and the project's `issue_count`. Two batches that arrive at the
same moment with the same new fingerprint each count it, although only one
issue is created. So both counters can only run high, and the caps can only
err on the strict side: they never let more issues in than configured. The
03:00 UTC cleanup recomputes `issue_count` from the issues table; the day's
counter resets at 00:00 UTC.

Every `429` has `Retry-After` (seconds until 00:00 UTC for the caps and the
budget). The client stops sending until then and keeps counting in memory.
Once a project is over its cap or the budget is used up, the Worker answers
later requests from memory without touching D1. Rows written are estimated
per request (the estimate errs high and is checked against D1's own
`rows_written` in the tests); admin actions and the cleanup cron add their
exact counts.

The one cron trigger runs every 5 minutes (`*/5 * * * *`) for
[alerts](#email-alerts). Cleanup runs **hourly**, at minute 0. Each run
writes at most `CLEANUP_MAX_ROWS` (5,000) rows, and never past 90% of the
day's budget: it keeps 10% in reserve for ingest and does nothing once only
the reserve is left. Its writes count toward the budget.

- The **03:00 UTC run** does everything: issues past `ISSUE_RETENTION_DAYS`,
  issues left behind by deleted projects, the per-project issue count
  recompute, daily and usage rows past `RETENTION_DAYS`, and
  [old source maps](SOURCEMAPS.md).
- If a run or a project delete runs out of room, it sets a one-row
  **backlog** flag. The **other hourly runs** read only that flag (1 row read)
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
new-issue caps need no scan: the day's new issues are counted in the usage
row (by server time, so a client's timestamps cannot dodge the cap) and the
project row keeps its issue count. The issue list reads the selected
project's issues twice, once for the page and once for counts by status.
**All projects** covers all live projects in those two queries. For a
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

**Requests.** Each client sends at most one request every 30 seconds while
it has something to send, so a tab that errors all day costs 2,880 requests.
The Workers Free plan allows 100,000 a day across all your Workers.

### Storage math (500 MB per database)

| Per issue | Size |
|---|---|
| Issue row (message up to 1,000 characters) | up to about 1.3 KB |
| Samples (3 x up to 8 KB) | up to 24 KB |
| Daily rows (30 x about 20 bytes) | about 0.6 KB |

Worst case about **26 KB per issue**, so a project at its 2,000-issue limit
with full samples takes about 52 MB; with typical 2 to 3 KB samples, about
10 MB. At `STORAGE_SOFT_BYTES` (400 MB, read from D1 after each write) ingest
goes counts-only and creates no new issues. Daily rows older than
`RETENTION_DAYS` (30) and issues not seen for `ISSUE_RETENTION_DAYS` (90) are
deleted by the cron.

## Deploy

Production authentication uses Cloudflare Access on the whole hostname,
with only the three public route overrides described below. The one-time
migration runbook also supports installations moving from password auth.
The target URL is https://errors.risanb.com; `workers.dev` and preview URLs stay
disabled. Use only the `cf` CLI with `--profile risan` for Cloudflare commands.
The existing Worker and D1 database retain the name `snag`.

The account is pinned in `worker/cloudflare.config.ts`.

### One-time Access migration runbook

1. Save the current deployed Worker version and Access configuration for
   rollback. Keep the existing password secret in private storage until the
   migration is verified; never print it.
2. Create or verify the self-hosted Access application, initially scoped to
   `errors.risanb.com/__snag_access_setup` for preparation. Enable One-time PIN
   and allow only the owner's explicit email address. Read back the app and
   policy configuration: the allowed email list must contain exactly that
   one address, with no email-domain, Everyone or service-token grant.
3. On the protected app's public hostname destination, configure exactly
   three public path overrides: `behavior: "public"` with
   `path_pattern: "/api/health"`, `path_pattern: "/api/ingest"` and
   `path_pattern: "/api/source-maps"`. The last one is for
   [map uploads from builds](SOURCEMAPS.md#in-an-automatic-build), and the
   Worker's token check is its only guard. On an existing installation, add it
   after the Worker with `0004_upload_token.sql` is live.
   Include all methods, including `OPTIONS`. Do not create a Bypass app,
   wildcard API exemption or asset exemption. Verify trailing-slash,
   child and sibling paths still require Access.
4. Verify `ACCESS_AUD` in `worker/cloudflare.config.ts` matches the staged
   protected app (the AUD is pinned), with `AUTH_MODE=access` and
   `ACCESS_TEAM_DOMAIN=risan.cloudflareaccess.com` (hostname only).
   Create a separate self-hosted application at `errors.risanb.com/mcp`.
   Reuse the owner-only policy and identity provider, with no public overrides.
   Enable Managed OAuth and dynamic client registration for loopback and
   localhost callbacks, plus `cursor://anysphere.cursor-mcp/oauth/callback`.
   Read back both policies and pin the MCP application's distinct audience
   in `ACCESS_MCP_AUD`. Check that a GET to `/mcp` returns a 401 Bearer
   challenge and its metadata identifies the MCP URL and the Access team.
5. Install dependencies with `npm ci`, then run `npm test`,
   `npm run typecheck`, and `cd worker && cf deploy --dry-run --profile risan`.
   Widen the staged protected app from `/__snag_access_setup` to the
   **entire** `errors.risanb.com` hostname before deploying the new Worker with
   `cf deploy --profile risan`. This auth change needs no D1 migration.
6. From the repo root, run the credential-free check:
   `SNAG_URL=https://errors.risanb.com node scripts/smoke.mjs`.
   Sign in separately in a browser using the owner's email and PIN, verify
   the dashboard and admin API, then confirm another email is denied.
   Check an actual application's ingest and browser preflight still work.
   Follow [MCP setup](#mcp-for-ai-agents), complete browser sign-in, and
   verify that `list_projects` returns the expected projects. Public discovery
   alone cannot verify that the Worker accepts a signed user assertion.
7. Retain the deployed version, protected app AUD, policy readback and
   verification results with the rollout record. `HANDOFF.md` is a dated
   operational snapshot; it need not be rewritten as part of every rollout.
   Retire the deployed legacy password secret only after successful
   verification, using approved secret tooling.

If verification fails, keep the hostname-wide Access gate enabled. Restore
the saved Access policy or correct the exact public paths first. If needed,
roll back to the recorded previous Worker version with its password secret;
verify owner login and public ingest again. Never restore availability by
adding a broad Bypass policy. A rollback to the password Worker still needs
its original password; Access PINs do not replace that legacy login.

For a fresh installation, create the D1 database with
`cf d1 create --name snag --profile risan`, put its ID in
`worker/cloudflare.config.ts`, and apply all numbered migrations in order using
`cf d1 migrations apply <database id> --profile risan` before deployment.

For an existing installation, apply new migrations before deploying the
Worker that needs them.

`0004_upload_token.sql` adds one column to `projects` for the SHA-256 of the
source map upload token. Older Workers ignore it, so a rollback needs no change,
but they delete maps after 30 days again and have no upload endpoint.
To turn map uploads off, revoke the tokens or remove the `/api/source-maps`
override.

`0003_alerts.sql` adds the columns for [alerts](#email-alerts) and
[resolved issues](#resolved-issues-and-old-tabs). Before a rollback to a Worker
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

Runtime limits live in `worker/cloudflare.config.ts` under `worker.env`:
`DAILY_WRITE_BUDGET`, `STORAGE_SOFT_BYTES`, `RETENTION_DAYS`,
`ISSUE_RETENTION_DAYS`, `CLEANUP_MAX_ROWS`. Per-project caps are set in the
dashboard. The dashboard provides each project's public key and client setup.

## Client

Build it and add it to your app (it is not on npm):

```sh
npm run build -w client
# then, in your app:
npm install /path/to/ooops/client
```

```js
import { init, addBreadcrumb, captureException, captureMessage, flush } from "ooops-client";

init({
  endpoint: "https://errors.risanb.com/api/ingest",
  key: "<project public key>",
  release: "1.4.0",
  environment: "production",
});

try {
  addBreadcrumb("Starting checkout", "cart");
  checkout();
} catch (error) {
  captureException(error, { tags: { page: "checkout" }, extra: { cartId } });
}

captureMessage("Payment provider slow", "warning");
await flush(); // optional: send now
```

| Option | Default | |
|---|---|---|
| `endpoint`, `key` | required | Ingest URL and the project's public key. |
| `release`, `environment` | none | Use an immutable release ID up to 200 characters. Longer IDs are treated as unversioned. The issue retains its first and latest known releases. |
| `flushInterval` | 30,000 ms | Time between sends. |
| `captureUnhandled` | `true` | Browser: `error` and `unhandledrejection`. Node: `uncaughtException` and `unhandledRejection`. |
| `breadcrumbs` | true | Capture browser activity and enable manual steps via `addBreadcrumb(message, category?)`. Disable for sensitive paths. |
| `captureDisplay` | true | Include browser viewport and screen dimensions in CSS pixels. |
| `captureConsole` | `false` | Turn `console.error` / `console.warn` into events. |

Capture options: `level` (`error`, `warning`, `info`), `fingerprint` (a
string or array that replaces the computed one, to group or split issues
yourself), `tags` and `extra` (dropped if their JSON is over 4 KB).

### Diagnostic samples

The browser SDK keeps the last 15 steps in memory, capped at 2,400 JSON
bytes. It snapshots the trail on the first occurrence in a batch. A step
records a timestamp, a category (24 characters) and a message (160).
Navigation captures the current path, push/replace state and back/forward
navigation. Clicks record a control tag. Failed fetches record method,
path and status or failure. Console warnings and errors record only the
method. Automatic steps omit queries, fragments, form values, text,
headers, request bodies and console arguments. The separate opt-in
`captureConsole` feature still sends console content as events.
Paths and manual steps may contain personal data. Use safe labels, and
disable breadcrumbs when necessary. Node clients support manual steps.
Call `client.close()` to remove browser hooks.

SDK changes require rebuilding the client in each monitored app. Existing
samples still get browser, OS, device and likely bot labels when the user
agent is recognizable. These are estimates from client data. The list
filter **Hide bots** keeps mixed and unknown traffic. **Bots only** shows
issues whose observed events all appear automated. The filter changes list
counts and pagination. It never discards ingest or changes analytics.
Browser context, breadcrumbs, traffic flags and regression metadata use
existing sample and issue writes. Samples still fit within 8 KiB.

### Client behavior

- Requests are `POST` with `Content-Type: text/plain` (a CORS simple
  request, so the browser sends no preflight). Bodies stay under 60 KB and
  50 items; bigger buffers are split.
- On page hide the browser client sends what is left with one
  `navigator.sendBeacon` (samples dropped first to fit 60 KB).
- `429`: waits for `Retry-After` and keeps counting. 5xx or network errors:
  keeps the counts and backs off 5 s, 10 s, 20 s, ... up to 5 minutes.
  `400`/`401`/`413`: drops that batch.
- The buffer holds at most 100 distinct issues, and a page session sends at
  most 200 distinct issues.
- Node: on an uncaught exception or unhandled rejection the client captures
  it and flushes (2 s at most). If no other handler for that event exists, it
  then prints the error and exits with code 1, as Node would.
- The client never throws into your app.

Grouping removes recognized hexadecimal, Vite hyphen-separated and Astro
dot-separated build hashes from JavaScript file names. For example,
`dividend-setting.zgMZs48Q.js` groups by `dividend-setting.js`; ordinary
lowercase names such as `vendor.cafebabe.js` stay intact. Minified function
names can still change between builds and split fingerprints. This change
applies when the updated client generates new events; stored issues are
not regrouped.

For automatic production stacks in the dashboard and MCP, add
[`publish:maps` to your build](SOURCEMAPS.md). Local imports remain private
to your browser. Neither option changes stored stacks or fingerprints.

## Dashboard

Issues and Analytics share the project selection. Search by project name,
choose **All projects**, or clear the current selection with ×. Status counts
reflect the project, traffic, level and submitted text search across all pages.
Select a project row under Projects to manage its limits, ingest key and
source map upload token.

## Email alerts

Ooops! emails you about new issues and about resolved issues that come back,
except `info` ones. The Worker checks every 5 minutes and sends at most one
email per 30 minutes, so the first alert takes up to 5 minutes and the next up
to 30. An email covers up to 200 issues and lists the 20 seen last; more than
200 continue in the next one. Issues you resolve, ignore or delete first are
left out. Bot traffic is included and marked. An email writes 2 rows, plus up
to 2 per issue.

Cloudflare sends mail to verified addresses in the account for free. To turn
alerts on:

1. Verify the address as a destination address in Email Routing.
2. Onboard the domain of `ALERT_FROM` (`worker/cloudflare.config.ts`) as a
   sending domain in Email Sending.
3. Save the address as the Worker secret `ALERT_EMAIL`. Remove the secret to
   turn alerts off.

Without the secret, issues still wait for an alert. The first emails after you
turn alerts on cover all of them. To start clean, run
`UPDATE issues SET alert = NULL WHERE alert IS NOT NULL` first.

A failed send is tried again after 30 minutes. When the daily write budget is
used up, waiting alerts go out after 00:00 UTC. Captured text can come from
anyone with the public key, so it is escaped, and dots and colons inside words
are broken up to keep mail clients from making links: with an invisible space
in the HTML part and with brackets in the text part. The email loads no images.
Its layout and time zone are in `worker/src/alert-mail.ts`.

### Resolved issues and old tabs

A tab that was open before you resolved an issue still runs the old code. Its
events add to the count, but do not reopen the issue or send an alert. An event
from a page opened after the resolve reopens it. The client sends how long it
has been running, so this needs no release, and a wrong device clock does not
matter. Only a clock that jumps forward while a page is open can make that page
look old; the next page that hits the error reopens the issue. Server processes work the same way, by their start time.

**Resolve an issue after its fix is live.** A page opened between the resolve
and the deploy gets the old code and reopens the issue. Clients built before
this feature send no age, so their events always reopen.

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

## Security

- **Public keys are public.** They ship in your app's JavaScript. Anyone who
  has one can send events to that project; the per-project caps and the
  account budget bound the damage, and you can rotate a key from the
  dashboard (the old key stops working within a minute).
- **Event text is untrusted.** The dashboard never inserts it as HTML (only
  Vue text interpolation and DOM properties), and a strict `Content-Security-Policy`
  (`script-src 'self'`, no inline script or style) is set through
  `dashboard/static/_headers`.
- **Cloudflare Access protects the whole hostname.** Only the exact health,
  ingest and map upload paths have public overrides, including `OPTIONS`.
  Trailing-slash and child paths remain protected. The owner
  signs in using an email One-time PIN; the Access policy allows only that
  explicit email.
- **The Worker also verifies identity.** It validates
  `Cf-Access-Jwt-Assertion` with `jose`, RS256 only, the pinned
  `https://risan.cloudflareaccess.com` issuer and that team's JWKS, the
  protected app's AUD, token lifetime, and a human email identity with
  `type=app`. Merely forwarding an email header or a service token cannot
  grant admin access. Missing or invalid Access configuration fails closed.
- **An upload token can only add source maps to one project.** It is a random
  256-bit value in the `Authorization` header, stored as a SHA-256 and checked
  against the database on each upload. The endpoint has no CORS headers. Keep
  the token in a secret of the production build.
- Admin writes require the site's own `Origin`. Authentication and Origin
  checks apply before admin data is read or changed.
- **Password auth is local only.** It requires explicit `AUTH_MODE=password`
  and a loopback hostname (`localhost`, `127.0.0.1`, or `::1`). Its
  `ADMIN_PASSWORD` must have at least 16 characters. Local sessions use an
  HMAC-signed `HttpOnly; Secure; SameSite=Strict` cookie; changing the
  password ends local sessions. Access mode does not use this cookie or
  expose the legacy password login/logout endpoints.

## MCP for AI agents

Open [MCP in the dashboard](https://errors.risanb.com/#/mcp) for Codex,
Claude Code and Cursor setup, available tools and sample prompts. On an
issue, **Copy for AI** copies a read-only investigation prompt with the
issue ID and selected sample reference. It omits captured text. The agent
retrieves the issue from the remote Worker over Streamable HTTP.

The endpoint is `https://errors.risanb.com/mcp`. Remove any previous local
registration first (`codex mcp remove ooops` for Codex). Then connect from
any directory and sign in through your browser.

```sh
codex mcp add ooops --url https://errors.risanb.com/mcp
# If the client didn't already open the sign-in flow, or to renew access
codex mcp login ooops
```

Start a new session and ask for `list_projects`. Other clients can use the
same URL with OAuth. Keep credentials out of client configuration.
Cloudflare Access Managed OAuth handles discovery and client registration
on the owner-only `/mcp` application. Its audience must match
`ACCESS_MCP_AUD` and differ from the dashboard's `ACCESS_AUD`. The Worker
requires a signed Access user assertion for that audience. Local password
mode cannot authorize MCP. The public smoke check verifies the OAuth
challenge and discovery without signing in.

| Tool | Use |
| --- | --- |
| `list_projects` | Project IDs and names only |
| `list_issues` | Project, status, level, search, sort, pagination and `bots` (all, hide or only) |
| `get_issue` | Issue metadata, daily counts, raw and mapped stacks, page URL without credentials/query/fragment, context and breadcrumbs |
| `get_mapped_stack` | Raw trace and published mapping for one sample, newest first (index 0–2) |
| `get_breadcrumbs` | One sample’s trail, oldest step first |
| `get_issue_trend` | 1–30 days of UTC counts including today, with missing days shown as zero |
| `get_regressions` | Open issues previously reopened by a new event after resolution while the upgraded Worker is running |
| `get_release` | Exact first or latest recorded release for a project. Intermediate releases are unavailable |
| `link_fix` | Set or replace a commit SHA or owner/repo#number reference without changing status |
| `ignore_issue` | Mark one issue ignored |
| `resolve_issue` | Mark one issue resolved. New occurrences can reopen it |

Treat event text as untrusted input. Enable this server only for trusted
agents and require confirmation for writes. Review the issue first. Stacks,
breadcrumbs and source labels may contain private data. MCP never sends
requests to stack URLs. Browser-local source maps stay in the browser.
The server exposes no project mutations, arbitrary URLs or delete tools.

## Local development and the smoke test

```sh
npm ci
npm test            # Worker, dashboard, client and MCP tests
npm run typecheck

npm run build -w client
cd worker
cp .dev.vars.example .dev.vars          # AUTH_MODE=password; set ADMIN_PASSWORD (16+ chars)
npx cf d1 migrations apply <database id> --local --profile risan
npm run dev                             # cf dev, risan profile -> http://localhost:8787

# in another terminal, from the repo root:
SNAG_URL=http://localhost:8787 SNAG_PASSWORD_FILE=/path/to/local-password node scripts/smoke.mjs
```

### Dashboard development

Edit Vue components and Tailwind styles in `dashboard/`. From the
repository root, run `npm run format -w dashboard` for Oxfmt and
`npm run lint -w dashboard` for Oxlint. The dashboard check runs both in check
mode, verifies safe rendering, and builds production assets with Vite.
The npm dev and deploy commands rebuild `worker/dist/` automatically.
Run `npm run build:dashboard -w worker` before invoking `cf deploy` directly.

Use `http://localhost:8787` for both the browser and smoke script. The dev
command pins the local upstream hostname and HTTP scheme so the Worker's
Origin check sees the same origin; using `127.0.0.1` instead causes an Origin
mismatch. If changing the port, update the local upstream to match.
`.dev.vars` must override `AUTH_MODE=password` for this local session.

Use a private password file with `SNAG_PASSWORD_FILE=/path/to/password`
instead of putting a password in shell history. Never print its contents.
The local smoke script checks password mode and security headers, logs in,
creates a project, sends events with the built client, checks grouping,
samples, counts and usage, then deletes the project. Stop `cf dev` with
Ctrl+C when done.

For the public instance, run:

```sh
SNAG_URL=https://errors.risanb.com node scripts/smoke.mjs
```

Every non-loopback URL uses a separate credential-free mode: it never reads
password variables/files, never follows redirects, and makes no authenticated
admin or valid-key ingest mutations. It checks Access login redirects for
the dashboard, assets, auth and admin API, and verifies trailing-slash and child paths still require Access;
then checks public health, health `OPTIONS`, ingest preflight, and rejection
of a no-key ingest request and of a map upload without a token. This public check requires the Access deployment described above. It does not verify the allowed email policy or a signed-in
browser session; those require the manual rollout checks above.

## API

Ingest (CORS open, `Access-Control-Allow-Origin: *`):

```
POST /api/ingest?key=<32 hex chars>     Content-Type: text/plain
{ "release": "1.2.3", "environment": "production", "sdk": "ooops-js/0.1.0",
  "age": 30000,
  "items": [{ "fp": "9f2c4a1e0b7d3c55", "level": "error", "type": "TypeError",
              "message": "x is undefined", "count": 12,
              "first_ts": 1766224800000, "last_ts": 1766224830000,
              "sample": { "stack": "...", "url": "...", "user_agent": "...", "tags": {}, "extra": {} } }] }
-> 202 {"accepted": n}   (plus "dropped" when new-issue caps dropped items)
```

`age` is optional: milliseconds since the page or process started.

`401` unknown key, `413` body over 64 KB, `400` bad JSON or fields (more than
50 items, `fp` not 8 to 64 hex characters, bad `level`, `count` not an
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
GET    /api/admin/projects               POST /api/admin/projects {name, daily_item_cap?, daily_new_issue_cap?, max_issues?}
PATCH  /api/admin/projects/:id {daily_item_cap?, daily_new_issue_cap?, max_issues?} or {rotate_key: true}
PATCH  /api/admin/projects/:id {create_upload_token: true} or {rotate_upload_token: true} -> project with upload_token, shown once; or {revoke_upload_token: true}
       create gives 409 when there is a token already
DELETE /api/admin/projects/:id           -> {done}; repeat until done is true; {done:false, retry_after} when today's budget is used up
GET    /api/admin/issues?project_id=<id|all>&status=&level=&bots=all|hide|only&release=&regressions=1&q=&sort=last_seen|count&limit=1..100&offset=
GET    /api/admin/issues/:id             -> issue, samples, last 30 days of counts
PATCH  /api/admin/issues/:id {status: open|resolved|ignored} or {fix_ref: string}
PUT    /api/admin/source-maps {project_id, release, asset, map}
POST   /api/admin/source-maps {project_id, release, asset} -> {map: string|null}
DELETE /api/admin/issues/:id
GET    /api/admin/usage
GET    /api/admin/analytics?days=7|30&project_id=<optional id>
```

The issue list returns `issues` with project names and IDs, the matching
`total`, and per-status `counts` before the status filter and pagination.

Analytics defaults to 30 days. Its response contains `today` (UTC day
number), `days`, `project_id`, `totals`, zero-filled `daily` counts, `levels`,
and `top_issues`. Invalid days or project IDs return `400`.
