# MCP for AI agents

## Turn it on

1. In Cloudflare Zero Trust, create a second self-hosted Access application, for
   `errors.example.com/mcp`. Use the same policy as the dashboard, with no
   public paths.
2. Turn on Managed OAuth, with dynamic client registration for loopback and
   localhost callbacks. Two agents need their own callback in the list too:
   - Cursor: `cursor://anysphere.cursor-mcp/oauth/callback`
   - Antigravity: `https://antigravity.google/oauth-callback`
3. Copy the AUD tag of this application to `mcpAud` in `instance.mjs`. It must
   differ from `accessAud`. Then run `npm run go-live`,
   which also checks the sign-in for agents.

## Connect an agent

Open **MCP** in the dashboard for Codex,
Claude Code and Cursor setup, available tools and sample prompts. On an
issue, **Copy for AI** copies a read-only investigation prompt with the
issue ID and selected sample reference. It omits captured text. The agent
retrieves the issue from the remote Worker over Streamable HTTP.

The endpoint is `https://errors.example.com/mcp`. Remove any previous local
registration first (`codex mcp remove ooops` for Codex). Then connect from
any directory and sign in through your browser.

```sh
codex mcp add ooops --url https://errors.example.com/mcp
# If the client didn't already open the sign-in flow, or to renew access
codex mcp login ooops
```

| Agent | Command |
|---|---|
| Claude Code | `claude mcp add --transport http --scope user ooops https://errors.example.com/mcp`, then `/mcp` in a session to sign in |
| OpenCode | `opencode mcp add --global --url https://errors.example.com/mcp ooops`, then `opencode mcp auth ooops` |
| Antigravity | `agy mcp add ooops https://errors.example.com/mcp` |

Start a new session and ask for `list_projects`. Other clients can use the
same URL with OAuth. Keep credentials out of client configuration.
Cloudflare Access Managed OAuth handles discovery and client registration
on the owner-only `/mcp` application. Its audience must match
`mcpAud` and differ from the dashboard's `accessAud`. The Worker
requires a signed Access user assertion for that audience. Local password
mode cannot authorize MCP. The public smoke check verifies the OAuth
challenge and discovery without signing in.

| Tool | Use |
| --- | --- |
| `list_projects` | Project IDs, names, website addresses and client versions only |
| `list_jobs` | [Scheduled jobs](jobs.md) with their last good run, late ones first |
| `list_issues` | Project, status, level, search, environment, sort, pagination and `bots` (all, hide or only) |
| `get_issue` | Issue metadata, daily counts, raw and mapped stacks, page URL without credentials/query/fragment, context and breadcrumbs |
| `get_mapped_stack` | Raw trace and published mapping for one sample, newest first (index 0–2) |
| `get_breadcrumbs` | One sample’s trail, oldest step first |
| `get_issue_trend` | 1–30 days of UTC counts including today, with missing days shown as zero |
| `get_regressions` | Open issues previously reopened by a new event after resolution while the upgraded Worker is running |
| `get_release` | Exact first or latest recorded release for a project. Intermediate releases are unavailable |
| `create_project` | Create a project by name, with the address of its website if it has one. Returns its ID, its public key and the ingest endpoint for `init()` |
| `link_fix` | Set or replace a commit SHA, owner/repo#number or owner/repo@sha reference without changing status |
| `ignore_issue` | Ignore one issue for good, or with `ignore_days` or `ignore_events` until it goes on after that |
| `resolve_issue` | Mark one issue resolved, or with `in_next_release` from the next release on. New occurrences can reopen it |

Treat event text as untrusted input. Enable this server only for trusted
agents and require confirmation for writes. Review the issue first. Stacks,
breadcrumbs and source labels may contain private data. MCP never sends
requests to stack URLs. Browser-local source maps stay in the browser.
The server can create a project, but it cannot change or delete one. It never
returns an upload token, because that is a secret and an agent keeps what it
reads: create the token in the dashboard. There are no arbitrary URLs or delete tools.
