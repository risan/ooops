# Ooops!

A small error tracker you host yourself, on Cloudflare's free plan. It catches
errors in your browser apps, Node.js apps and Cloudflare Workers, groups the repeats, and emails you when
something new breaks.

[Homepage](https://ooops.risanb.com) · [Set it up](#get-the-code) · [Docs](#docs)

![The issue list, with made-up errors from three apps](site/public/img/issues.webp)

- **One issue, not 10,000 errors.** Repeats are counted inside your app before
  they are sent, so even a noisy app needs few database writes. An
  error normally stays the same issue after a new build, also in minified code.
- **Readable stack traces.** Upload your source maps to see the original file
  and line. The cause of an error (`error.cause`) is shown below it.
- **What led to the error.** Page changes, clicks and failed requests, plus the
  browser, screen size and release.
- **Your own work stays out.** The client sends nothing from environments that you
  choose, such as development, and the issue list can show one environment.
- **Less noise.** Errors of browser extensions are left out, and you can ignore more.
- **Cloudflare Workers too.** One line reports what your Worker throws.
- **Email alerts** for new errors, for resolved ones that come back, and for known
  ones that suddenly happen much more often, only from the environments you choose.
  You also get one when Ooops! itself reaches a limit and stops recording.
- **Missed jobs.** You get an email when a scheduled job does not run, or does not end well.
- **Quick to tidy up.** Resolve or ignore many issues at once, ignore one for a
  week or for its next 100 events, or resolve it in the next release, before the fix is live.
- **One tab is not a crowd.** An issue shows in how many page visits it happened, not only
  how often.
- **MCP server**, so that Claude Code, Codex or Cursor can look into an issue.

It is made for one person's web apps. It has no team roles, performance tracing
or session replay.

## Get the code

You need Node.js 22.19 or newer.

```sh
git clone https://github.com/risan/ooops.git
cd ooops
npm ci
```

## Try it on your computer

This step is optional. It needs no Cloudflare account.

```sh
npm run try
```

Open <http://localhost:8787> and log in with the password from
`worker/.dev.vars`. It is made for you on the first start.

## Set it up

**With a coding agent:** paste this into Claude Code, Codex or another agent.

```text
Set up Ooops!, a self-hosted error tracker, on my Cloudflare account.
Clone https://github.com/risan/ooops and follow docs/agent-setup.md step by step.
Ask me before you create or change anything on Cloudflare.
```

**By hand:** follow the steps below.

You need a free Cloudflare account and a domain that is on it. These steps use
`errors.example.com` as the address of your tracker, and `ooops` as the name of
the Worker and the database. Choose others if you already use them: a deploy
replaces a Worker or a DNS record with the same name.

### 1. Create the database

```sh
npx cf auth login
npx cf accounts list                           # shows your account ID
export CLOUDFLARE_ACCOUNT_ID=<your account ID>
npx cf d1 create --name ooops                  # shows your database ID
```

### 2. Lock the dashboard

Cloudflare Access asks for a login before anyone can open the dashboard. In the
[Cloudflare dashboard](https://dash.cloudflare.com/), go to **Zero Trust** >
**Access controls** > **Applications**:

1. Create a **Self-hosted** application with the public hostname
   `errors.example.com`.
2. Add a policy that allows only your email address.
3. Edit the application. Under **Destinations** > **Public path overrides**, add
   exactly these paths, so that your apps can send errors:
   - `/api/health`
   - `/api/ingest`
   - `/api/source-maps`
4. Copy the application's **AUD tag**, and your team domain
   (`your-team.cloudflareaccess.com`).

### 3. Fill in `instance.mjs`

Replace every value in [`instance.mjs`](instance.mjs) with yours. It is the only
file to change, and it holds no secrets. Set `mcpAud` and `alertFrom` to `""`
for now.

### 4. Deploy

Create the tables, and say yes to the migrations:

```sh
npm run migrate
```

When each migration shows ✅, deploy:

```sh
npm run go-live
```

This also checks that the dashboard asks for a login and that the three public
paths are open. Continue only after a deploy that finished and a check that passed:

- **Does it say DANGER?** Your new dashboard is open to everyone. Delete the new
  Worker in the Cloudflare dashboard. Its name and account are in your
  `instance.mjs`. Then correct step 2 and deploy again.
- **Did the deploy not finish?** Correct the error and run `npm run go-live` again.
- **Does the address not answer yet?** That is normal for a new address, for up to
  30 minutes. Run `npm run go-live -- --check` until it passes.
- **Did you change `instance.mjs`?** Run `npm run go-live` again, because the Worker
  needs the new values.

Then open `https://errors.example.com` and log in.

### 5. Add it to your app

Commit your `instance.mjs`, then copy the client into your app:

```sh
git commit -am "Use my settings"
npm run export:app -- ../my-app/src/vendor/ooops
```

In the dashboard, open **Projects** and create a project to get its key. Then
start the client as early as you can in your app:

```js
import { init, captureException } from "./vendor/ooops/index.js";

init({
  endpoint: "https://errors.example.com/api/ingest",
  key: "<project key>",
  release: "1.0.0",
  environment: globalThis.location?.hostname === "localhost" ? "development" : "production",
});

// Errors that your code does not handle are caught for you. Report the ones that you handle:
try {
  checkout();
} catch (error) {
  captureException(error);
}
```

Nothing is sent from localhost with these settings, so that errors from your own
work do not fill the database. [More about environments](docs/client.md#environments).

To test the whole path, send one message from your live app, then refresh the
dashboard. For a test on localhost, add `skipEnvironments: []` to `init` first:

```js
import { captureMessage, flush } from "./vendor/ooops/index.js";

captureMessage("Hello from my app", "warning");
await flush();
```

The key is public. It can only send errors and reports of [scheduled jobs](docs/jobs.md), not read them.

### 6. Turn on what you want

| | |
|---|---|
| Readable stack traces | [SOURCEMAPS.md](SOURCEMAPS.md) |
| Email alerts | [docs/alerts.md](docs/alerts.md) |
| Emails about missed jobs | [docs/jobs.md](docs/jobs.md) |
| MCP for AI agents | [docs/mcp.md](docs/mcp.md) |

## Docs

- [Client options and behavior](docs/client.md)
- [Dashboard and analytics](docs/dashboard.md)
- [Scheduled jobs](docs/jobs.md)
- [Limits and the Cloudflare free plan](docs/limits.md)
- [Upgrade, settings and rollback](docs/operations.md)
- [Security](docs/security.md)
- [HTTP API](docs/api.md)
- [Development and tests](docs/development.md)

## How it is built

One Cloudflare Worker, one D1 database and one cron trigger.

| Folder | |
|---|---|
| `worker/` | Receives errors, serves the dashboard's API, sends alerts, cleans up |
| `dashboard/` | The Vue dashboard |
| `client/` | The JavaScript client for your apps |
| `mcp/` | The MCP server |
| `scripts/` | Migrations, source maps, client export and the smoke test |
| `site/` | The homepage |

## License

[MIT](LICENSE), except for two parts made by others:

- The Inter and IBM Plex Mono fonts: [SIL Open Font License](site/public/fonts/).
- The Cloudflare types in `worker/worker-configuration.d.ts`:
  [Apache License 2.0](worker/worker-configuration.LICENSE.txt).
