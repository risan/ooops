# Setup guide for coding agents

You are setting up Ooops! for the person who gave you this file. It ends with a
working tracker on their own Cloudflare account, and a test message in it. The
[README](../README.md) has the same steps for people.

**Rules**

- Run commands from the root of this repository. Use `npx cf`, not `wrangler`.
- Before each step that creates or changes something on Cloudflare, say what it
  does and wait for a yes. Never replace something that already exists there.
- Never print secrets. The values below are IDs, not secrets.
- When a step fails, stop and show the error. Do not go on.

## 1. Ask

1. The address for the tracker, for example `errors.example.com`. The domain has
   to be on their Cloudflare account, and the address must be unused.
2. The email address that may log in to the dashboard.
3. Their time zone, for example `Europe/Berlin`.
4. The app that should send its errors, if it is on this computer.

## 2. Prepare

Node.js 22.19 or newer is needed.

```sh
npm ci
npx cf auth login        # the person signs in through the browser
npx cf accounts list
export CLOUDFLARE_ACCOUNT_ID=<account ID>
npx cf zones list        # the domain must be here, with status "active"
```

With more than one account, ask which one to use. Set the variable again in each
new shell.

## 3. Create the database

```sh
npx cf d1 create --name ooops
```

Keep the ID that it prints.

## 4. Lock the dashboard

Do this before the first deploy, so that the dashboard is never open.

```sh
npx cf zero-trust organization get
```

Keep `auth_domain`. When there is no organization, the person has to open **Zero
Trust** in the [Cloudflare dashboard](https://dash.cloudflare.com/) once and
choose a team name on the Free plan.

```sh
npx cf zero-trust identity-providers list
```

When the list is empty, add the login by email code:
`npx cf zero-trust identity-providers create --body '{"type":"onetimepin","name":"Email code","config":{}}'`.

Then create the application. Change the address and the email, and nothing else.
The three public paths let apps send errors; every other path needs the login.

```sh
npx cf zero-trust access applications create --body '{
  "type": "self_hosted",
  "name": "Ooops!",
  "session_duration": "24h",
  "destinations": [{
    "type": "public",
    "uri": "errors.example.com",
    "overrides": [
      { "path_pattern": "/api/health", "behavior": "public" },
      { "path_pattern": "/api/ingest", "behavior": "public" },
      { "path_pattern": "/api/source-maps", "behavior": "public" }
    ]
  }],
  "policies": [{
    "name": "Owner",
    "decision": "allow",
    "include": [{ "email": { "email": "you@example.com" } }]
  }]
}'
```

Keep `aud` from the answer.

## 5. Fill in `instance.mjs`

Replace every value. `accessTeam` is the `auth_domain`, `accessAud` is the
`aud`, `databaseName` and `workerName` are `ooops`. Set `mcpAud` and `alertFrom`
to `""` for now. No value of the previous owner may stay in the file.

## 6. Deploy

```sh
npm run migrate          # answer yes
```

Continue only when each migration shows ✅. Then:

```sh
npm run deploy && SNAG_URL=https://errors.example.com node scripts/smoke.mjs
git commit -am "Use my settings"
```

The smoke test must pass: it checks that the dashboard is locked and that the
public paths are open. A new address can need a few minutes first.

## 7. Connect the app

1. Ask the person to open `https://errors.example.com`, log in, create a project
   under **Projects** and give you its key. The key is public.
2. Copy the client: `npm run export:app -- <app>/src/vendor/ooops`.
3. Call `init` as early as possible in the app, as in
   [Add it to your app](../README.md#5-add-it-to-your-app).
4. Send a test message with `captureMessage("Hello from my app", "warning")`
   and `await flush()`. Ask the person if it is in the dashboard, then remove it.

## 8. Offer the rest

Ask which of these they want: [readable stack traces](../SOURCEMAPS.md),
[email alerts](alerts.md) and [MCP for agents](mcp.md).
