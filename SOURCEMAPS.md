# Private source maps

## Automatic mapping

Generate hidden maps in each monitored web app and publish the mapping
metadata from that same build. The dashboard and MCP look up exact matches
automatically when you open a sample. The original captured stack remains
available even when a map is missing or invalid.

For Astro, generate hidden maps locally in `astro.config.mjs`:

```js
import { defineConfig } from "astro/config";

export default defineConfig({
  vite: {
    build: {
      sourcemap: "hidden",
    },
  },
});
```

Run the production build and keep the `.map` files from `dist/_astro/` privately.
For example, choose `dist/_astro/Cart.ABC123.js.map` for the generated stack asset
`/_astro/Cart.ABC123.js`. Do not publish the `.map` files with your public site.
Hidden maps suppress the sourceMappingURL comment; the files still need to be
excluded from deployment. A source map containing a `file` field must match the
selected generated filename. Never substitute a map from another build.

Set the client’s `release` to an immutable build ID. Add the following
publication step to the build after generating the hidden maps and before
deploying. Use Node 22.19+ with the Ooops checkout and its dependencies
installed. The publisher signs in with an upload token in an automatic build,
or with the dashboard owner session on your own machine. A public ingest key
cannot publish maps.

### In an automatic build

1. In the dashboard, open **Projects**, select the project and choose
   **Create token**. The token is shown once. Ooops! stores only its SHA-256.
2. Save it as the build secret `OOOPS_UPLOAD_TOKEN`, for **production builds
   only**. Preview builds run code from any branch, so they must not have it.
3. Run the publisher in the build, after the maps are generated:

```sh
npm run publish:maps -- 3 "$RELEASE" /path/to/app/dist
```

The token decides the project, so the project ID in the command is not used.
The token can only add maps to that project. It cannot read or replace maps,
and it opens no other route. **Rotate token** replaces it and **Revoke token**
removes it. Both take effect immediately, also for an upload that is still
running. When
`OOOPS_UPLOAD_TOKEN` is set but malformed or empty, the publisher stops. It
does not try the owner session.

The publisher handles each map on its own, so one bad file does not keep the
others from being stored. It tries network and server errors three times. A
rejected token, a quota or a server that does not answer ends the upload. If any
map is missing at the end, the command fails and says how many were stored and
why the others were not. Running it again is safe. The whole upload takes at
most three minutes.

An app in another repo does not need an Ooops checkout in its build. From a clean
commit on `main`, run `npm run export:app -- /path/to/app/src/lib/vendor/ooops`.
It writes the built client, a self-contained `upload-maps.mjs` without any owner
login, and a `manifest.json` with the commit and the SHA-256 of each file, for
the app to check in a test. When Cloudflare Workers Builds deploys the app, its
build calls `publishMaps(directory)` after the maps are generated, and
gives `buildRelease()` to the client as its `release`:

- In a build of `main` with the secret `OOOPS_UPLOAD_TOKEN`, it uploads the maps.
  A failed upload prints a warning, and the deploy goes on.
- In every build, it deletes the maps from the directory, so that they never
  become public.

Pass `{ prefix: "/shop/" }` when the directory is not the root of the site. Any
other build can call `uploadMaps(token, release, directory)`, and must delete the maps
itself. Use a directory of its own: the script
stops when it finds a file that it did not write, or one that changed since. If
an export stops halfway, restore the directory with git and run it again.

### With the owner session

```sh
# Sign in once, and renew when Access expires.
cloudflared access login --quiet https://errors.example.com

# Run from the Ooops checkout on each build. Replace 3 with the project ID.
npm run publish:maps -- 3 "$RELEASE" /path/to/app/dist
```

The command recursively finds `.js.map`, `.cjs.map` and `.mjs.map` files.
It derives public paths relative to the build directory. Supply an optional
fourth argument such as `/shop/` for a URL prefix. Use the same exact ID,
including its length and case, everywhere. Applications appending a query
to a script URL require a matching query in the explicit API asset key.
The CLI handles paths without queries. Never give a browser or a build
a dashboard session.

**Exclude .map files from the deployed output.** The publisher reads the
build directory without modifying it. Hidden source maps still contain code.
The publisher strips `sourcesContent` and extension fields before transmission.
File paths, source roots and symbol names are still sensitive. The Worker
stores only mapping metadata, and only the admin API and MCP can read it.
It never fetches code, follows URLs in stacks or serves public map files.
The dashboard decodes maps in the browser and MCP decodes them in the Worker. No source snippets are exposed.

For mappings over 200,000 characters the Worker checks metadata and encoding
only. Use the publisher for full position validation, also enforced by both readers.

Maps are immutable per project ID, release and exact asset path plus query.
A repeat upload of identical metadata succeeds. A conflicting upload fails.
The serialized metadata limit is 1,500,000 bytes per file, with an aggregate
32 MiB payload cap and 1,500 files across projects. One release can hold at
most 6 MiB and 300 files, so that it cannot take the room of other projects. An
upload over a cap gets `429` and stores nothing. When the whole store is full, the
cleanup then runs at the next full hour to make room.

The daily cleanup keeps the maps of the newest 3 releases of each project,
whatever their age. A release is as old as its first map. While more than
24 MiB or 1,100 files would remain, the cleanup also deletes the oldest
releases of all projects, but never a project's newest one. Maps of deleted
projects go too. A cleanup run that is cut off by its row limit while it makes
room can leave an old release partly mapped.

Each publication uses one row plus write accounting. Uploads stop near
storage limits and at the 80% write threshold. Automatic lookup tries up to
six distinct assets and 4.5 million characters of metadata per dashboard sample.
For stored maps the dashboard and MCP share two more limits: how far source
paths may expand, and 65,536 characters for the mapped stack. Over the first
one the frames of that map stay raw, over the second one the whole stack does.
Maps that you import in the browser have no such limits, unless a stored map is
used in the same stack.
MCP decodes up to six distinct release and asset pairs and 128 KiB of metadata
across all samples per request. If a map exceeds the budget, the tool flags
`map_lookup_failed` and keeps the original frames. The same fallback applies to unusually long
or whitespace-heavy stack lines and source paths that expand excessively.
Unmatched frames stay raw.

## Browser-local overrides

Open an issue sample and expand **Private source maps**. Select its generated
asset path and choose the matching local file. This overrides published
mappings for that asset in this browser. **Show raw trace** restores the
ingested trace. **Copy** copies whichever version is visible. Forgetting a
local override restores any available published map.

Imports are stored in IndexedDB under project ID, the selected
sample's exact release and generated URL pathname plus query. Different hostnames
with the same path and query share that asset identity within a project/release.
There is no basename fallback or latest-release fallback. Samples without a
release cannot import maps. The operator chooses the full asset path explicitly,
including for maps that omit their `file` field; filename checks cannot prove
that a map belongs to a build.

Maps survive page reloads in this browser/profile and origin. **Forget selected
map** removes the selected asset's map. **Forget maps for this release** removes
all maps for that project and release, including assets absent from this sample.
Clearing browser site data removes every saved map. Browser eviction,
private mode or storage limits can make persistence unavailable; the raw trace
remains usable. Maps are accessible to other users of the same browser profile
and to scripts running on the dashboard origin, so use a trusted browser.

The local file importer never uploads a map or source.
It never follows `sourceRoot`, `sources`, or sourceMappingURL links. Embedded
`sourcesContent` is stored as part of the imported map but is neither executed
nor rendered. Source paths and mapped function names are rendered as plain text.
Copying a mapped trace deliberately puts those labels on the clipboard.

The importer supports flat version 3 JSON maps up to 10 MiB, bounded to 500,000
mapping separators and segments. Indexed/sectioned maps, malformed mappings and
invalid source references are rejected. V8/Chromium and Firefox/WebKit frames
with HTTP(S) or absolute-path `:line:column` locations are supported; native,
eval and unsupported stack formats remain raw. Mapping uses greatest-lower-bound
lookup from `@jridgewell/trace-mapping`, with browser columns converted from
one-based to zero-based and back. No surrounding original-source snippets are
shown.

Vite bundles the browser dependency locally from the npm lockfile. The
dashboard build includes the map reader, and the generated files stay out of
Git. Run `npm run build:dashboard --workspace worker` before a direct
`cf deploy`. The npm dev and deploy commands build the dashboard automatically.
Focused tests run with `npm run test:sourcemaps --workspace worker`.
