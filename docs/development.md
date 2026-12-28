# Development

```sh
npm ci
npm test            # Worker, dashboard, client and MCP tests
npm run typecheck

npm run build -w client
cd worker
cp .dev.vars.example .dev.vars          # AUTH_MODE=password; set ADMIN_PASSWORD (16+ chars)
cd ..
npm run migrate -- --local
npm run dev                             # http://localhost:8787

# in another terminal, from the repo root:
SNAG_URL=http://localhost:8787 SNAG_PASSWORD_FILE=/path/to/local-password node scripts/smoke.mjs
```

GitHub runs the type check and the tests for each pull request and each change on
`main` ([test.yml](../.github/workflows/test.yml)). It keeps no artifacts and no
cache: an install takes about 10 seconds there, so a cache would not save time.
A rule in the repo settings lets changes reach `main` only through a pull request
that passed both runs.

The tests check the values of `instance.mjs` in this repo, so some fail in a
copy with other values. For such a copy, use the checks in
[Upgrade](operations.md#upgrade).

## Dashboard development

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
SNAG_URL=https://errors.example.com node scripts/smoke.mjs
```

Every non-loopback URL uses a separate credential-free mode: it never reads
password variables/files, never follows redirects, and makes no authenticated
admin or valid-key ingest mutations. It checks Access login redirects for
the dashboard, assets, auth and admin API, and verifies trailing-slash and child paths still require Access;
then checks public health, health `OPTIONS`, ingest preflight, and rejection
of a no-key ingest request and of a map upload without a token. This public check needs the Access setup of the README. It does not verify the allowed email policy or a signed-in
browser session or the database; check those yourself after a deploy.

## The homepage

[ooops.risanb.com](https://ooops.risanb.com) is the static folder
`site/public/`, with no build step. `npm run deploy:site` publishes it as its
own Worker, `ooops-site`. It does not touch the tracker.
[PagePatrol](https://github.com/risan/pagepatrol) counts its visits, and clicks on
the buttons with a name in `data-pagepulse-click`. A copy of
the homepage needs its own script tag, its own address in `_headers`, and its
domain under **Sites** in PagePatrol. Without the last one, no visit is counted. The next section
says when it is deployed.

## Automatic deploys

Cloudflare (Workers Builds) deploys this repo's own instance on each push to
`main`. The connections are in the Cloudflare dashboard of each Worker, under
**Settings > Build**, so a copy of this repo has none.

| Worker | Deployed when | Command |
|---|---|---|
| `snag`, the tracker | any file changes | `npm run build:dashboard --workspace worker`, then `cd worker && npx cf deploy` |
| `ooops-site`, the homepage | a file in `site/` changes | `npm run deploy:site` |

- **A merge is a deploy.** Cloudflare does not wait for the tests on `main`.
- **Cloudflare runs no migrations.** Run `npm run migrate` from the pull
  request's branch first. Merge only when each migration shows ✅, or when there
  is none left to apply. The old code runs on the new tables until the deploy
  ends, so a migration must not break it.
- **Check the tracker after a merge.** Wait until `Workers Builds: snag` is green on
  the merged commit in GitHub, then run `npm run go-live -- --check`. Before
  that, the check can pass on the old version.
