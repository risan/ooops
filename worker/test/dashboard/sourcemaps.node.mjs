import assert from "node:assert/strict";
import { test } from "node:test";
import { IDBFactory } from "fake-indexeddb";
import { assetPath, checkMapAsset, stackFrames, parseMap, mappedFrame, mapRecord, forgetScope } from "../../../dashboard/sourcemaps.js";

const map = JSON.stringify({ version: 3, file: "app.min.js", sources: ["../src/checkout.ts"], sourcesContent: ["throw new Error('example');"], names: ["calculateTotal"], mappings: "AAAAA" });

test("maps V8 and WebKit frames with correct column base; keeps unknown lines", () => {
  const stack = "Error: synthetic\n    at minified (https://example.test/assets/app.min.js:1:1)\nminified@https://example.test/assets/app.min.js:1:1\n    at native";
  const frames = stackFrames(stack);
  const trace = parseMap(map);
  assert.equal(frames[1].asset, "/assets/app.min.js");
  assert.equal(mappedFrame(frames[1], trace), "    at minified (../src/checkout.ts:1:1) [calculateTotal]");
  assert.equal(mappedFrame(frames[2], trace), "minified@../src/checkout.ts:1:1 [calculateTotal]");
  assert.equal(mappedFrame(frames[0], trace), "Error: synthetic");
  assert.equal(mappedFrame({ ...frames[1], line: 9 }, trace), frames[1].text);
  const secondColumn = parseMap(JSON.stringify({ version: 3, sources: ["src.ts"], names: [], mappings: "CAAG" }));
  assert.equal(mappedFrame(frames[1], secondColumn), frames[1].text);
  assert.match(mappedFrame({ ...frames[1], column: 2 }, secondColumn), /src\.ts:1:4/);
});

test("exact asset paths preserve directories and query, rejecting unsupported locations", () => {
  assert.equal(assetPath("https://example.test/a/app.js?v=2"), "/a/app.js?v=2");
  assert.notEqual(assetPath("/b/app.js"), assetPath("/a/app.js"));
  assert.equal(assetPath("data:text/javascript,test"), null);
  assert.equal(stackFrames("at https://example.test/app.js:0:1")[0].asset, undefined);
});

test("malformed, indexed and oversized maps fail safely", () => {
  for (const text of ["broken", "null", "{}", JSON.stringify({ version: 3, sources: [], names: [], mappings: "g" }), JSON.stringify({ version: 3, sources: [], names: [], mappings: "AAAA" }), JSON.stringify({ version: 3, sources: [], names: [], mappings: "!" }), JSON.stringify({ version: 3, sources: [], names: [], mappings: "", sections: [] })]) {
    assert.throws(() => parseMap(text));
  }

  assert.throws(() => parseMap(" ".repeat(10 * 1024 * 1024 + 1)), /10 MiB/);
});

test("embedded source and remote source roots are data only; no network requests", () => {
  const previous = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("Network must not be used");
  };

  try {
    const trace = parseMap(JSON.stringify({ version: 3, sources: ["checkout.ts"], sourceRoot: "https://private.example/", names: [], sourcesContent: ["<img src=x onerror=alert(1)>"], mappings: "AAAA" }));
    assert.match(mappedFrame(stackFrames("at https://example.test/app.js:1:1")[0], trace), /https:\/\/private\.example\/checkout.ts:1:1/);
  } finally {
    globalThis.fetch = previous;
  }
});

test("IndexedDB persists only exact project/release/path; forget preserves other scopes", async () => {
  const db = new IDBFactory();
  await mapRecord("put", 1, "release-a", "/assets/app.js", map, db);
  assert.equal(await mapRecord("get", 1, "release-a", "/assets/app.js", undefined, db), map);

  for (const [project, release, asset] of [[2, "release-a", "/assets/app.js"], [1, "release-b", "/assets/app.js"], [1, "release-a", "/other/app.js"]]) {
    assert.equal(await mapRecord("get", project, release, asset, undefined, db), null);
  }

  await mapRecord("put", 1, "release-b", "/assets/app.js", map, db);
  await mapRecord("put", 1, "release-a", "/assets/extra.js", map, db);
  await mapRecord("delete", 1, "release-a", "/assets/app.js", undefined, db);
  assert.equal(await mapRecord("get", 1, "release-a", "/assets/app.js", undefined, db), null);
  await forgetScope(1, "release-a", db);
  assert.equal(await mapRecord("get", 1, "release-a", "/assets/extra.js", undefined, db), null);
  assert.equal(await mapRecord("get", 1, "release-b", "/assets/app.js", undefined, db), map);
  await assert.rejects(mapRecord("put", 1, null, "/assets/app.js", map, db), /exact sample release/);
});


test("Astro hidden-map shape matches file basename and literal source labels", () => {
  const trace = parseMap(JSON.stringify({ version: 3, file: "Page.Cq123.js", sources: ["../../src/components/Cart.astro"], sourcesContent: ["---\nconst total = 1;\n---"], names: [], mappings: "AAAA" }));
  assert.doesNotThrow(() => checkMapAsset(trace, "/_astro/Page.Cq123.js"));
  assert.throws(() => checkMapAsset(trace, "/_astro/Page.other.js"), /does not match/);
  const literal = parseMap(JSON.stringify({ version: 3, sources: ["src/$&.ts"], names: [], mappings: "AAAA" }));
  assert.equal(mappedFrame(stackFrames("at https://example.test/app.js:1:1")[0], literal), "at src/$&.ts:1:1");
  assert.throws(() => parseMap(JSON.stringify({ version: 3, sources: [], names: [], mappings: ";".repeat(500001) })), /too many/);
});
