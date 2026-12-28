# Client

The client is not on npm. Copy it into your app, from a clean commit:

```sh
npm run export:app -- /path/to/app/src/vendor/ooops
```

The folder also holds `upload-maps.mjs`, which sends
[source maps](../SOURCEMAPS.md) from your build. Its `publishMaps()` also deletes them
afterwards; with `uploadMaps()` you must do that yourself. Run the command again to
update the client, and commit the folder with your app. The dashboard
[marks projects with an old client](dashboard.md#client-versions). Keep its `LICENSE` file.

```js
import { init, addBreadcrumb, captureException, captureMessage, flush } from "./vendor/ooops/index.js";

init({
  endpoint: "https://errors.example.com/api/ingest",
  key: "<project public key>",
  release: "1.4.0",
  environment: globalThis.location?.hostname === "localhost" ? "development" : "production",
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
| `skipEnvironments` | `["development", "dev", "local", "test"]` | `init` does nothing in these [environments](#environments). |
| `flushInterval` | 30,000 ms | Time between sends. |
| `captureUnhandled` | `true` | Browser: `error` and `unhandledrejection`. Node: `uncaughtException` and `unhandledRejection`. |
| `breadcrumbs` | true | Capture browser activity and enable manual steps via `addBreadcrumb(message, category?)`. Disable for sensitive paths. |
| `captureDisplay` | true | Include browser viewport and screen dimensions in CSS pixels. |
| `redact` | `false` | [Hide private text](#private-text) in what is sent. |
| `ignore` | none | Texts and expressions of [errors to leave out](#errors-that-are-not-yours). |
| `captureNoise` | `false` | Also send [errors of browser extensions](#errors-that-are-not-yours) and other noise. |
| `captureConsole` | `false` | Turn `console.error` / `console.warn` into events. |

Capture options: `level` (`error`, `warning`, `info`), `fingerprint` (a
string or array that replaces the computed one, to group or split issues
yourself), `tags` and `extra` (dropped if their JSON is over 4 KB).

## Vue

In production, Vue catches the errors in your components and only writes them to
the console, so the client does not see them. Before you mount the app, give them to the
browser's own [`reportError`](https://developer.mozilla.org/en-US/docs/Web/API/Window/reportError).
The client catches them there, like every error that your code does not handle:

```js
const app = createApp(App);

if (import.meta.env.PROD) {
  app.config.errorHandler = (error) => reportError(error);
}
```

In Astro, do this in the file of the
[`appEntrypoint`](https://docs.astro.build/en/guides/integrations-guide/vue/#appentrypoint)
option of `@astrojs/vue`, and add `&& !import.meta.env.SSR`, or a broken page would not
stop the build. That file must not import the client: when the client cannot be
downloaded, your components would not start. Astro also hides the errors of a component
that cannot start. Pass them on where you call `init`:

```js
addEventListener("astro:hydration-error", ({ detail }) => captureException(detail.error));
```

## Cloudflare Workers

A Worker cannot share timers and requests between its events, so do not call `init()`
there. Use `worker.js` from the same folder:

```js
import { workerClient } from "./vendor/ooops/worker.js";

const errors = workerClient({
  endpoint: "https://errors.example.com/api/ingest",
  key: "<public key>",
  release: "1.4.2",
  environment: "production",
  redact: true, // see "Private text"
});

export default errors.watch({
  async fetch(request, env, context) {
    try {
      await sendMail(env);
    } catch (error) {
      errors.captureException(error, context, { tags: { part: "mail" } });
    }

    return new Response("ok");
  },
});
```

- **`watch(handler)`** reports what `fetch`, `scheduled`, `queue` and `email` throw, and
  throws it again, so the Worker answers as before. The tags name the handler, and for `fetch`
  the method and the path. It takes the object that a Worker exports, not a class.
- **`captureException(error, context, options)`** and
  **`captureMessage(message, context, level, options)`** report what your code handles itself.
  They need the third argument of the handler, because it keeps the Worker running until the
  error is sent. Where you do not have it, pass `{ waitUntil }` from `cloudflare:workers`.
- **`checkIn(name, minutes, context)`** reports that a [scheduled job](jobs.md) ended well.
- **Local runs:** a local server runs the same code. So give `environment` or `key` a value that
  only the deployed Worker has. With a [skipped environment](#environments) or an empty `key`
  nothing is sent.

Each error is sent once: when the tracker does not answer, it is lost, so also log it. When
the tracker is in the same Cloudflare zone, it must use a custom domain, as in the README, and
not a route.

## Errors that are not yours

The browser client leaves out some errors that nobody handled, because you cannot fix them:

- errors with only code of a browser extension in their stack
- `Script error.`, which is all that a browser says about a script of another site
- `ResizeObserver loop` messages, which are harmless

Use `captureNoise: true` to get them too. These rules do not apply to what your app reports
itself.

Your own list goes into `ignore`. It applies to everything, also to what your app reports. A
text must be a part of `<type>: <message>`, such as `TypeError: x is undefined`, and an
expression must match it. For `captureMessage` it is the message alone. Both see the text
before `redact` changes it. The causes are not checked:

```js
import { STALE_FILES, init } from "./vendor/ooops/index.js";

init({
  // ...
  ignore: ["NotAllowedError", /^Error: quota/i, STALE_FILES],
});
```

`STALE_FILES` matches a file of your app that could not be loaded. A tab from before a deploy
causes that, because its files are gone. But a broken deploy causes it too, so it is not
ignored until you add it.

## Private text

An error message can hold what a visitor typed, a file name or a whole address. With
`redact: true` the client changes these before it sends anything:

- In messages, also those of causes and of your own steps: quoted text becomes
  `<text>`, a word with a slash becomes `<url>`, email addresses become `<email>` and
  numbers become `<n>`. All text from the first quote to the last one is removed.
- In messages of the browser itself, names from code stay, as in
  `Cannot read properties of undefined (reading 'price')`. So do not read a property
  whose name is private, such as `ages["Bob"]`, from something that can be undefined.
- In stacks: only the function, file, line and column stay. Source maps work, except
  for scripts whose address needs the part after `?`.
- An object that is not an error becomes `[object]`, without its fields.
- In the paths of pages and requests: email addresses, numbers, and parts with a space,
  a quote or a letter outside English are removed.

It cannot know that a word without quotes is private, as in `Could not load Bob`. So do
not put such text into your own messages. `tags` and `extra` are sent as you pass them.

## Environments

When `environment` is in `skipEnvironments`, `init` returns `null` and writes one
line to the console. It catches no errors and sends nothing, and the other
functions do nothing. The names must match exactly. Only the name counts: an app
that always says `production` also sends from localhost. So take the name from
the place where the app runs:

| App | `environment` |
|---|---|
| Website, skip `localhost` | `globalThis.location?.hostname === "localhost" ? "development" : "production"` |
| Website, send only from the live address | `globalThis.location?.hostname === "www.example.com" ? "production" : "development"` |
| Vite | `import.meta.env.MODE` |
| Node | `process.env.NODE_ENV` |

The first two also work in code that runs on a server too, where there is no
`location`: the first one then says `production`, the second one `development`.
Other local addresses, such as `127.0.0.1`, are not `localhost`.

Your own list replaces the default one. This also skips a staging site:

```js
skipEnvironments: ["development", "dev", "local", "test", "staging"]
```

Use `skipEnvironments: []` to send from everywhere. An app without an
`environment` always sends.

The dashboard can filter the issue list by environment. It shows the issues that
were seen there at least once, but their counts include all environments. An issue
remembers its first 10 environments. A name longer than 200 characters is ignored. Issues without one are only in the list of
all environments.

## Diagnostic samples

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

## Client behavior

- Requests are `POST` with `Content-Type: text/plain` (a CORS simple
  request, so the browser sends no preflight). Bodies stay under 60 KB and
  50 items; bigger buffers are split.
- When the page is hidden, the browser client tries to send what is left with
  `navigator.sendBeacon`: up to 50 items, without samples when they do not fit
  in 60 KB. It uses a normal request in a browser without beacons, and sends
  nothing while it waits after a failure or when `captureUnhandled` is off.
- `429`: waits for `Retry-After` and keeps counting. 5xx or network errors:
  keeps the counts and waits at least 5 s, 10 s, 20 s, ... up to 5 minutes. The
  next flush after that wait sends them. Issues that no longer fit in the buffer by
  then are dropped.
  `400`/`401`/`413`: drops that batch.
- The buffer holds at most 100 distinct issues, and a page session sends at
  most 200 distinct issues. Further new ones are dropped, so delivery is best
  effort.
- Node: on an uncaught exception or unhandled rejection the client captures
  it and flushes. If no other handler for that event exists, it waits 2 s at most,
  then prints the error and exits with code 1, as Node would.
- The client never throws into your app.

Grouping removes recognized hexadecimal, Vite hyphen-separated and Astro
dot-separated build hashes from JavaScript file names. For example,
`dividend-setting.zgMZs48Q.js` groups by `dividend-setting.js`; ordinary
lowercase names such as `vendor.cafebabe.js` stay intact.

A minifier gives functions and classes new short names in each build. So when a
stack is minified (a frame is after column 120, or after column 40 on line 1),
grouping ignores function, class and error type names of up to 3 characters. The error message then also
decides the group, because without names many errors in one bundle look the same.
Minified variables, quoted values, links, email addresses, numbers and IDs in the
message do not count. When your own messages hold other changing text, such as a
name without quotes, each text becomes its own issue: pass a `fingerprint` for
that error.

The new rule works for events from an updated client. Stored issues are not
regrouped, so after an update to client 0.2.0 an error with a minified stack
appears once more as a new issue, with an alert email. Errors with a readable
stack keep their issue, except in rare cases, such as a very long line.

## Causes

When an error has a [`cause`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error/cause),
the sample shows it below the stack trace as `Caused by:`, with its own frames.
Source maps work on these frames too. The errors in an `AggregateError` are shown
the same way. A sample holds at most 5 causes, with 8 frames and 300 characters of
message each. A cause that is a plain object is sent as its first 10 fields, only
those with text, a number or true/false, so keep personal data out of them. The
cause of an `Error` does not change the grouping.

```js
try {
  await fetch(paymentUrl);
} catch (error) {
  captureException(new Error("Checkout failed", { cause: error }));
}
```

For automatic production stacks in the dashboard and MCP, add
[`publish:maps` to your build](../SOURCEMAPS.md). Local imports remain private
to your browser. Neither option changes stored stacks or fingerprints.
