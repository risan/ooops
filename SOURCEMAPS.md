# Private source maps

Open an issue sample, expand **Private source maps** beneath the trace, select
its exact generated asset path and choose the corresponding local `.map` file.
Mapped frames appear automatically. **Show raw trace** restores the ingested
trace; **Copy** copies whichever version is visible. Unmatched frames retain
raw locations. Nothing changes the stored event, grouping or fingerprint.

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

Initialize the Snag client with the same immutable `release` identifier used for
that build. Imports are stored in IndexedDB under project ID, the selected
sample's exact release and generated URL pathname plus query. Different hostnames
with the same path and query share that asset identity within a project/release.
There is no basename fallback or latest-release fallback. Samples without a
release cannot import maps. The operator chooses the full asset path explicitly,
including for maps that omit their `file` field; filename checks cannot prove
that a map belongs to a build.

Maps survive page reloads in this browser/profile and origin. **Forget selected
map** removes the selected asset's map. **Forget maps for this release** removes
all maps for that project and release, including assets absent from this sample.
Clearing Snag's browser site data removes every saved map. Browser eviction,
private mode or storage limits can make persistence unavailable; the raw trace
remains usable. Maps are accessible to other users of the same browser profile
and to scripts running on the dashboard origin, so use a trusted browser.

Source-map handling makes no network requests and never uploads a map or source.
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

The browser dependency is bundled locally, pinned by the npm lockfile. Rebuild
with `npm run build:dashboard --workspace worker`; commit `worker/public/sourcemaps.js`
with source changes. `npm run check:dashboard --workspace worker` rejects stale
bundles, and the worker test command includes this check. The committed bundle
also supports direct `cf deploy`; npm dev/deploy commands rebuild it first.
Focused tests run with `npm run test:sourcemaps --workspace worker`.
