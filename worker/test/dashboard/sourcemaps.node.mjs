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

test("build publisher strips embedded source and extensions and preserves nested paths", async (t) => {
  const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { publish } = await import("../../../scripts/publish-maps.mjs");
  const root = await mkdtemp(join(tmpdir(), "ooops-maps-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "_astro"));
  await writeFile(join(root, "_astro", "app.min.js.map"), JSON.stringify({ ...JSON.parse(map), extra: "private extension" }));
  const requests = [];
  const count = await publish("3", "release-a", root, "/base", async () => "synthetic.token.only", async (url, init) => {
    requests.push({ url, init });

    return Response.json({ ok: true });
  });
  assert.equal(count, 1);
  const { url, init } = requests[0];
  assert.equal(url, "https://errors.risanb.com/api/admin/source-maps");
  assert.equal(init.redirect, "manual");
  assert.equal(init.method, "PUT");
  assert.equal(JSON.parse(init.body).asset, "/base/_astro/app.min.js");
  assert.doesNotMatch(init.body, /sourcesContent|throw new|extension/);
  await assert.rejects(publish("3", "", root), /Usage/);
  await assert.rejects(publish("3", "release-a", root, "/", async () => "synthetic.token.only", async () => new Response(null, { status: 302 })), /HTTP 302/);
});

test("automatic lookup respects release, caps requests, deduplicates paths, and falls back to raw", async () => {
  const { publishedMaps, renderTrace } = await import("../../../dashboard/trace.js");
  const frames = stackFrames(["at https://site.test/app.min.js:1:1", "at /app.min.js:1:1", ...Array.from({length: 9}, (_, i) => "at /chunk" + i + ".js:1:1")].join("\n"));
  const scopes = [];
  const lookup = async scope => {
    scopes.push(scope);

    if (scope.asset !== "/app.min.js") {
      throw new Error("Unavailable");
    }

    return { map };
  };
  await publishedMaps(3, "", frames, lookup);
  assert.equal(scopes.length, 0);
  const { maps, failed } = await publishedMaps(3, "abc", frames, lookup);
  assert.deepEqual(scopes[0], { project_id: 3, release: "abc", asset: "/app.min.js" });
  assert.equal(scopes.length, 6);
  assert.equal(failed, true);
  assert.match(renderTrace(frames, maps), /calculateTotal.*\nat .*calculateTotal.*\nat \/chunk0.js:1:1/);
});

test("only complete frame locations can match published maps", () => {
  for (const location of ["file:///tmp/app.js", "chrome-extension://extension-id/app.js", "bundle/app.js", "https://shop.test/a(dir)/app.js", "//remote.test/app.js"]) {
    for (const text of ["at " + location + ":1:1", "at fn (" + location + ":1:1)", "fn@" + location + ":1:1"]) {
      assert.deepEqual(stackFrames(text), [{ text }]);
    }
  }

  assert.equal(stackFrames("at async load (/test/app.js?v=2:1:1)")[0].asset, "/test/app.js?v=2");

  for (const file of ["cart v1.js", "a+b.js", "résumé.js"]) {
    assert.doesNotThrow(() => checkMapAsset({ file }, "/" + encodeURIComponent(file)));
  }

  assert.throws(() => checkMapAsset({ file: "x.js" }, "/bad%.js"));
});

test("publisher keys match browser URL paths and skip unpublishable roots", async (t) => {
  const { mkdir, mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { publish } = await import("../../../scripts/publish-maps.mjs");
  const { publishedMaps } = await import("../../../dashboard/trace.js");
  const root = await mkdtemp(join(tmpdir(), "ooops-assets-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "assets"));
  const keys = [];
  const files = ["[slug].js", "a+b.js", "chunk@2.js", "cart v1.js", "résumé.js", "100%.js"];

  for (const file of files) {
    await writeFile(join(root, "assets", file + ".map"), JSON.stringify({ ...JSON.parse(map), file }));
  }

  await publish("3", "example", root, "/", async () => "test.token.only", async (_, init) => {
    keys.push(JSON.parse(init.body).asset);

    return Response.json({ ok: true });
  });

  const paths = ["[slug].js", "a+b.js", "chunk@2.js", "cart%20v1.js", "r%C3%A9sum%C3%A9.js", "100%25.js"];
  const frames = stackFrames(["/", "//a.js", ...paths.map(name => "/assets/" + name)]
    .map(path => "at https://site.test" + path + ":1:1").join("\n"));
  const requested = [];
  const result = await publishedMaps(3, "example", frames, async ({ asset }) => {
    requested.push(asset);

    return { map: null };
  });
  assert.deepEqual(requested, paths.map(name => "/assets/" + name));
  assert.deepEqual(keys.sort(), requested.sort());
  assert.equal(result.failed, false);
});

test("maps anonymous V8 async, nested Firefox and WebKit labels without losing asset prefixes", () => {
  const trace = parseMap(map);

  for (const label of ["at async ", "render/onClick@", "setup/<@", "module code@", "global code@", "get total@"]) {
    for (const origin of ["", "https://shop.test"]) {
      const [frame] = stackFrames(label + origin + "/app.min.js:1:1");
      assert.equal(frame.asset, "/app.min.js");
      assert.equal(mappedFrame(frame, trace), label + "../src/checkout.ts:1:1 [calculateTotal]");
    }
  }

  assert.equal(stackFrames("/assets/@/app.js:1:1")[0].asset, "/assets/@/app.js");
  assert.equal(stackFrames("file:///assets/@/app.js:1:1")[0].asset, undefined);
});

test("checks encoded deltas, segment boundaries and index bounds without a decoded table", () => {
  const parse = mappings => parseMap(JSON.stringify({ ...JSON.parse(map), mappings }));

  for (const mappings of [",A", "A,,A", "A,", "A,;", "AA", "AAA", "AAAAAA", "B", "D", "ggggggE", "ggggggggA", "AAAD", "AACA;AAFA", "ACAA", "AAAAC", "C,F", "Ȁ"]) {
    assert.throws(() => parse(mappings), mappings);
  }

  assert.throws(() => parse("AAAA,".repeat(280000) + "ACAA"));

  for (const mappings of ["", ";;", "C,D", "CAAA,DAAA", "A,CAAA;;AAAAA", "gBAAA,CAAC;AAAD", "AACA;AADA"]) {
    assert.doesNotThrow(() => parse(mappings), mappings);
  }
});

test("a missing timeout API leaves saved local mappings available", async (t) => {
  const { attach } = await import("../../../dashboard/sourcemaps.js");
  const previous = { indexedDB: globalThis.indexedDB, document: globalThis.document, timeout: AbortSignal.timeout };
  t.after(() => {
    globalThis.document = previous.document;
    globalThis.indexedDB = previous.indexedDB;
    AbortSignal.timeout = previous.timeout;
  });

  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network request");
  });
  globalThis.indexedDB = new IDBFactory();
  globalThis.document = {
    createElement() {
      return { append() {}, setAttribute() {}, addEventListener() {}, querySelector() { return this; } };
    },
  };
  AbortSignal.timeout = undefined;
  await mapRecord("put", 1, "abc", "/app.min.js", map);
  let rendered;
  attach({
    projectId: 1,
    release: "abc",
    stack: "at /app.min.js:1:1",
    container: document.createElement("section"),
    onChange(text) {
      rendered = text;
    },
  });
  await t.waitFor(() => rendered?.includes("checkout.ts"));
  assert.equal(fetch.mock.callCount(), 0);
});
