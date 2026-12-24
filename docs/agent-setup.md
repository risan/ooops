# Setup guide for coding agents

You are setting up Ooops! for the person who gave you this file. It ends with a
working tracker on their own Cloudflare account, and a test message in it. The
[README](../README.md) has the same steps for people.

**Rules**

- Run commands from the root of this repository. Use `npx cf`, not `wrangler`.
- Before each step that creates or changes something on Cloudflare, say what it
  does and wait for a yes. Never replace something that already exists there:
  a deploy overwrites a Worker or a DNS record with the same name **without
  asking**, so the checks in step 3 are the only protection.
- Never print secrets. The values below are IDs, not secrets. Keep the
  `| node scripts/brief.mjs`: the full lists describe the person's other apps.
- When a step fails, stop and show the error. Do not go on.

## 1. Ask

1. The address for the tracker, for example `errors.example.com`. The domain has
   to be on their Cloudflare account, and the address must be unused. Nobody
   should open it before step 7, because a computer can remember for 30 minutes
   that an address does not exist.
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
```

With more than one account, ask which one to use. Set the variable again in each
new shell.

## 3. Check that nothing is in the way

These commands only read. Use the person's own domain and address:

```sh
npx cf zones list --account-id "$CLOUDFLARE_ACCOUNT_ID" --name example.com
npx cf dns records list --zone example.com --name errors.example.com
npx cf dns records list --zone example.com --name '*.example.com'
npx cf workers get ooops
npx cf d1 list --name ooops
npx cf zero-trust access applications list --per-page 100 --page 1 | node scripts/brief.mjs
```

Go on only when all of this is true:

- The domain is in the first list, with status `active`.
- Both DNS lists are empty. A longer address such as `errors.shop.example.com`
  also needs the check for `*.shop.example.com`. If there is a record for the
  address, ask for another address. If there is a wildcard record, the address
  may already work for another app: ask the person before you use it.
- The Worker does not exist (error 404), and no database has exactly this name.
- No Access application covers the address, also not with a wildcard such as
  `*.example.com`. Read the next pages too, until one is empty.
- The person looked in the Cloudflare dashboard, because `cf` cannot list these:
  under their domain > **Workers Routes**, no route covers the address, and no
  Worker has it as a custom domain, also not for previews only.

When a name or the address changes, **run all the checks again** with the new one,
and use it everywhere below. A command that fails in any other way is not a yes:
stop and show the error.

## 4. Create the database

```sh
npx cf d1 create --name ooops
```

Keep the ID that it prints.

## 5. Lock the dashboard

Do this before the first deploy, so that the dashboard is never open.

```sh
npx cf zero-trust organization get
```

Keep `auth_domain`. When there is no organization, the person has to open **Zero
Trust** in the [Cloudflare dashboard](https://dash.cloudflare.com/) once and
choose a team name on the Free plan. Then run the command again.

```sh
npx cf zero-trust identity-providers list --per-page 100 --page 1 | node scripts/brief.mjs
```

Keep the `id` of the provider with type `onetimepin`: it sends a code to any
email address.

When there is none, adding it can affect other apps. Every Access application
without its own `allowed_idps` accepts all providers, so it would also accept
email codes, for example next to a company login with a second factor. Look for
such applications in the list from step 3. If there are any, name them, explain
this and let the person decide. Do not change those applications yourself. Then:

```sh
npx cf zero-trust identity-providers create --body '{"type":"onetimepin","name":"Email code","config":{}}'
```

Then create the application. Change the address, the provider ID and the email,
and nothing else. The three public paths let apps send errors; every other path
needs the login.

```sh
npx cf zero-trust access applications create --body '{
  "type": "self_hosted",
  "name": "Ooops!",
  "session_duration": "24h",
  "allowed_idps": ["<ID of the onetimepin provider>"],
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

Keep `id` and `aud` from the answer.

## 6. Fill in `instance.mjs`

Replace every value. `accessTeam` is the `auth_domain`, `accessAud` is the
`aud`, `databaseName` and `workerName` are the names from step 3. Set `mcpAud`
and `alertFrom` to `""` for now. No value of the previous owner may stay in the file.

## 7. Deploy

First read the application back:

```sh
npx cf zero-trust access applications get <application ID>
```

Compare it with `instance.mjs`. Do not deploy unless all of this is true:

- `uri` is exactly the `hostname`, and `aud` is the `accessAud`.
- `overrides` has the three public paths from step 5, and no other.
- There is one policy: `allow`, with only the person's email address.
- `allowed_idps` has only the `onetimepin` provider.

Then create the tables:

```sh
npm run migrate          # without a terminal, it answers yes by itself
```

Continue only when each migration shows ✅. Tell the person: the next command
puts the tracker online, and if the new dashboard turns out to be open, you will
delete the new Worker at once. Ask for a yes to both.

After the yes, **run the checks of step 3 for the DNS address and the Worker
again**, because something may have taken them in the meantime. When they are still
free, deploy directly after it:

```sh
npm run go-live
```

It deploys, waits up to two minutes for the address, and then checks that the
dashboard is locked and that the public paths are open. It does the check also
when the deploy fails, because a part of it can be online already. Continue only
after a deploy that finished and a check that passed. Otherwise go through this
list in this order:

1. **It says DANGER:** everyone can open the dashboard. Look at `created_on` of
   `npx cf workers get <workerName>`. When it is after your yes from the person,
   and `CLOUDFLARE_ACCOUNT_ID` is the `accountId` of `instance.mjs`, take the
   Worker offline with `npx cf workers delete <workerName> --force`. Without
   `--force` the command stops, because it cannot ask you. Check with the first
   command that it is gone (error 404). Then find the difference in the Access
   application, and start this step again. In every other case do not delete
   anything: tell the person at once.
2. **The deploy did not finish:** show the error. After the correction, start this
   step again: ask, check and deploy. The Worker may exist now. Go on only when
   its `created_on` shows that it is from your own try. When the person does not
   want to go on now, run `npm run go-live -- --check` once more after 30
   minutes, because a part of the deploy can still come online.
3. **Only the address does not exist or does not answer yet:** this is normal for a
   new address. Run `npm run go-live -- --check` every few minutes. When it still
   fails after 30 minutes, show the result and stop.
4. **The check shows another problem:** compare the Access application with step 5
   and `instance.mjs` with step 6. After a change in the Access application, run
   `npm run go-live -- --check`. After a change in `instance.mjs`, run
   `npm run go-live`, because the Worker needs the new values.

Save the settings with `git commit -am "Use my settings"`, and ask the person to
log in. A code must arrive by email.

## 8. Connect the app

1. Ask the person to create a project under **Projects** and give you its key.
   The key is public. With [MCP](mcp.md) connected, you can offer to do this
   yourself with `create_project`.
2. Copy the client: `npm run export:app -- <app>/src/vendor/ooops`.
3. Call `init` as early as possible in the app, as in
   [Add it to your app](../README.md#5-add-it-to-your-app). A Vue app also needs
   [an error handler](client.md#vue).
4. Send a test message with `captureMessage("Hello from my app", "warning")`
   and `await flush()`. Ask the person if it is in the dashboard, then remove it.

## 9. Offer the rest

Ask which of these they want: [readable stack traces](../SOURCEMAPS.md),
[email alerts](alerts.md) and [MCP for agents](mcp.md).
