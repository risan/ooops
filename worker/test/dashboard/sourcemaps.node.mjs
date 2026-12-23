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

const TOKEN = "ooops_" + "0123456789abcdef".repeat(4);

async function buildDirectory(t) {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "ooops-token-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "app.min.js.map"), map);

  return root;
}

test("an upload token publishes to the token endpoint without any owner credential", async (t) => {
  const { publishFromCommand } = await import("../../../scripts/publish-maps.mjs");
  const root = await buildDirectory(t);
  const requests = [];
  const login = t.mock.fn(async () => "synthetic.token.only");
  const request = async (url, init) => {
    requests.push({ url, init });

    return Response.json({ ok: true });
  };

  assert.equal(await publishFromCommand(["3", "release-a", root], { OOOPS_UPLOAD_TOKEN: TOKEN }, login, request), 1);
  assert.equal(login.mock.callCount(), 0);
  const { url, init } = requests[0];
  assert.equal(url, "https://errors.risanb.com/api/source-maps");
  assert.equal(init.method, "PUT");
  assert.equal(init.redirect, "manual");
  assert.deepEqual(init.headers, { Authorization: "Bearer " + TOKEN, "Content-Type": "application/json" });
  assert.deepEqual(Object.keys(JSON.parse(init.body)), ["release", "asset", "map"]);

  await publishFromCommand(["3", "release-a", root], {}, login, request);
  assert.equal(login.mock.callCount(), 1);
  assert.equal(requests[1].url, "https://errors.risanb.com/api/admin/source-maps");
  assert.equal(requests[1].init.headers.Authorization, undefined);
});

test("a malformed upload token never falls back to the owner login, and errors never show it", async (t) => {
  const { publishFromCommand } = await import("../../../scripts/publish-maps.mjs");
  const root = await buildDirectory(t);
  const login = t.mock.fn(async () => "synthetic.token.only");
  const request = t.mock.fn(async () => Response.json({ ok: true }));

  for (const token of ["", "synthetic.token.only", TOKEN + "\n", TOKEN + "0", TOKEN.toUpperCase(), "Bearer " + TOKEN]) {
    await assert.rejects(publishFromCommand(["3", "release-a", root], { OOOPS_UPLOAD_TOKEN: token }, login, request), (error) => {
      assert.match(error.message, /malformed/);
      assert.ok(!token || !error.message.includes(token));

      return true;
    });
  }

  assert.equal(login.mock.callCount(), 0);
  assert.equal(request.mock.callCount(), 0);

  const failures = [
    async () => new Response(null, { status: 302, headers: { Location: "https://evil.test/" + TOKEN } }),
    async () => Response.json({ error: TOKEN }, { status: 401 }),
    async () => {
      throw new Error(TOKEN);
    },
  ];

  for (const failure of failures) {
    await assert.rejects(publishFromCommand(["3", "release-a", root], { OOOPS_UPLOAD_TOKEN: TOKEN }, login, failure, { retryDelay: 0 }), (error) => {
      assert.match(error.message, /Map publication failed/);
      assert.ok(!(error.stack + String(error.cause)).includes(TOKEN));

      return true;
    });
  }
});

async function buildWith(t, files) {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = await mkdtemp(join(tmpdir(), "ooops-many-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(root, name + ".js.map"), content);
  }

  return root;
}

const plainMap = JSON.stringify({ version: 3, sources: ["a.ts"], names: [], mappings: "AAAA" });
const ok = () => Response.json({ ok: true });

// Runs an upload in both modes: `answers` maps an asset to its answers in turn,
// the last one repeating.
async function uploads(root, answers) {
  const { publish, uploadMaps } = await import("../../../scripts/publish-maps.mjs");
  const results = [];

  for (const mode of ["token", "owner"]) {
    const requests = [];
    const request = async (_, init) => {
      const { asset } = JSON.parse(init.body);
      const turns = answers[asset] ?? [ok];
      const turn = requests.filter((sent) => sent === asset).length;
      requests.push(asset);

      return turns[Math.min(turn, turns.length - 1)]();
    };
    const run = mode === "token"
      ? uploadMaps(TOKEN, "one", root, "/", request, { retryDelay: 0 })
      : publish("3", "one", root, "/", async () => "synthetic.token.only", request, { retryDelay: 0 });
    const outcome = await run.then((count) => ({ count }), (error) => ({ message: error.message }));
    results.push({ requests, ...outcome });
  }

  assert.deepEqual(results[0], results[1]);

  return results[0];
}

test("one bad map does not keep the others of a release from being stored", async (t) => {
  const root = await buildWith(t, { a: "broken", b: plainMap, c: plainMap, d: plainMap, e: " ".repeat(10 * 1024 * 1024 + 1) });
  const secret = () => Response.json({ error: "private " + TOKEN }, { status: 409 });
  const { requests, message } = await uploads(root, { "/c.js": [secret] });
  assert.deepEqual(requests, ["/b.js", "/c.js", "/d.js"]);
  assert.match(message, /2 stored, 3 failed or not sent/);
  assert.match(message, /\(invalid source map[^;]*; HTTP 409; map over 10 MiB\)/);
  assert.doesNotMatch(message, /private|ooops_/);
});

test("a rejected size goes on, and a server error is tried again", async (t) => {
  const root = await buildWith(t, { a: plainMap, b: plainMap, c: plainMap });
  const status = (code) => () => new Response("x", { status: code });
  const lost = () => Promise.reject(new Error("reset"));

  const recovered = await uploads(root, { "/a.js": [status(500), ok], "/b.js": [lost, status(503), ok] });
  assert.deepEqual(recovered, { count: 3, requests: ["/a.js", "/a.js", "/b.js", "/b.js", "/b.js", "/c.js"] });

  const kept = await uploads(root, { "/a.js": [status(413)], "/b.js": [status(500)] });
  assert.deepEqual(kept.requests, ["/a.js", "/b.js", "/b.js", "/b.js", "/c.js"]);
  assert.match(kept.message, /1 stored, 2 failed or not sent \(HTTP 413; HTTP 500\)/);
});

test("a refused login, a quota, a redirect and a dead server end the upload", async (t) => {
  const root = await buildWith(t, { a: plainMap, b: plainMap, c: plainMap });
  const status = (code) => () => new Response("x", { status: code });

  for (const code of [401, 429, 302]) {
    const { requests, message } = await uploads(root, { "/b.js": [status(code)] });
    assert.deepEqual(requests, ["/a.js", "/b.js"]);
    assert.match(message, new RegExp("1 stored, 2 failed or not sent .*HTTP " + code));
  }

  const dead = await uploads(root, { "/a.js": [() => Promise.reject(new Error("offline " + TOKEN))] });
  assert.deepEqual(dead.requests, ["/a.js", "/a.js", "/a.js"]);
  assert.match(dead.message, /0 stored, 3 failed or not sent \(no answer from the server\)/);
});

test("the time limit cuts off a running request and ends the upload", async (t) => {
  const { createServer } = await import("node:http");
  const { publish, uploadMaps } = await import("../../../scripts/publish-maps.mjs");
  const root = await buildWith(t, { a: plainMap, b: plainMap, c: plainMap });
  let requests = 0;
  const server = createServer((_, response) => {
    requests += 1;

    // The second map never gets an answer.
    if (requests % 2) {
      response.setHeader("Content-Type", "application/json");
      response.end('{"ok":true}');
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const local = (url, init) => fetch("http://127.0.0.1:" + server.address().port, init);
  const options = { retryDelay: 0, timeLimit: 300 };

  for (const run of [
    () => uploadMaps(TOKEN, "one", root, "/", local, options),
    () => publish("3", "one", root, "/", async () => "synthetic.token.only", local, options),
  ]) {
    const start = performance.now();
    await assert.rejects(run(), /1 stored, 2 failed or not sent \(time limit\)/);
    assert.ok(performance.now() - start < 5000);
  }

  assert.equal(requests, 4);
});

test("a retry does not wait past the time limit", async (t) => {
  const { uploadMaps } = await import("../../../scripts/upload-maps.mjs");
  const root = await buildWith(t, { a: plainMap, b: plainMap });
  const request = t.mock.fn(async () => new Response("x", { status: 503 }));
  const start = performance.now();
  await assert.rejects(
    uploadMaps(TOKEN, "one", root, "/", request, { retryDelay: 60_000, timeLimit: 200 }),
    /0 stored, 2 failed or not sent \(time limit\)/,
  );
  assert.ok(performance.now() - start < 5000);
  assert.equal(request.mock.callCount(), 1);
});

test("a pause that takes exactly the remaining time gets no retry", async (t) => {
  const { uploadMaps } = await import("../../../scripts/upload-maps.mjs");
  const root = await buildWith(t, { a: plainMap });
  const request = t.mock.fn(async () => new Response("x", { status: 503 }));
  t.mock.method(performance, "now", () => 0);
  await assert.rejects(uploadMaps(TOKEN, "one", root, "/", request, { retryDelay: 5, timeLimit: 5 }), /\(time limit\)/);
  assert.equal(request.mock.callCount(), 1);
});

test("the whole upload has three minutes when no limit is given", async (t) => {
  const { publish, uploadMaps } = await import("../../../scripts/publish-maps.mjs");
  const root = await buildWith(t, { a: plainMap, b: plainMap, c: plainMap });
  let now = 0;
  t.mock.method(performance, "now", () => now);

  for (const [taken, expected] of [[89_000, 3], [90_000, 2]]) {
    const request = async () => {
      now += taken;

      return ok();
    };
    const slow = (error) => new RegExp(`${expected} stored, 1 failed or not sent .time limit.`).test(error.message);

    for (const run of [
      () => uploadMaps(TOKEN, "one", root, "/", request),
      () => publish("3", "one", root, "/", async () => "synthetic.token.only", request),
    ]) {
      if (expected === 3) {
        assert.equal(await run(), 3);
      } else {
        await assert.rejects(run(), slow);
      }
    }
  }
});

test("a bundle of the token upload has no owner login and does nothing on import", async (t) => {
  const { build } = await import("esbuild");
  const { fileURLToPath } = await import("node:url");
  const { outputFiles } = await build({
    stdin: {
      contents: 'export { uploadMaps } from "./upload-maps.mjs";',
      resolveDir: fileURLToPath(new URL("../../../scripts/", import.meta.url)),
    },
    bundle: true, format: "esm", platform: "node", write: false,
  });
  const code = outputFiles[0].text;
  assert.doesNotMatch(code, /cloudflared|CF_Authorization|child_process|process\.argv|api\/admin/);
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network request");
  });
  const bundle = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
  assert.deepEqual(Object.keys(bundle), ["uploadMaps"]);
  assert.equal(fetch.mock.callCount(), 0);
});

test("stored maps share one source path budget with MCP", async () => {
  const { publishedMaps, renderTrace } = await import("../../../dashboard/trace.js");
  const stack = "at /one.js:1:1\nat /two.js:1:1\nat /three.js:1:1";
  const expanding = (sources, sourceRoot) => JSON.stringify({ version: 3, sources, sourceRoot, names: [], mappings: "AAAA" });
  const stored = {
    // 1,024 sources of 10,064 characters each are over the budget at once.
    "/one.js": expanding(Array(1024).fill("x.ts"), "a/".repeat(5000)),
    // Each of these uses more than half of it.
    "/two.js": expanding(Array(16).fill("x.ts"), "b/".repeat(5000)),
    "/three.js": expanding(Array(16).fill("x.ts"), "c/".repeat(5000)),
  };
  const frames = stackFrames(stack);
  const { maps, failed } = await publishedMaps(1, "one", frames, async ({ asset }) => ({ map: stored[asset] }));
  assert.equal(failed, true);
  assert.deepEqual([...maps.keys()], ["/two.js"]);
  const lines = renderTrace(frames, maps).split("\n");
  assert.equal(lines[0], "at /one.js:1:1");
  assert.match(lines[1], /^at b\/b\//);
  assert.equal(lines[2], "at /three.js:1:1");
});

test("a mapped trace stops growing at the limit", async (t) => {
  const { renderTrace } = await import("../../../dashboard/trace.js");
  const long = (length) => parseMap(JSON.stringify({ version: 3, sources: ["a.ts"], names: ["n".repeat(length)], mappings: "AAAAA" }));
  let mapped = 0;
  const frames = stackFrames(Array(200).fill("at /app.js:1:1").join("\n")).map((frame) => ({
    ...frame,
    get asset() {
      mapped++;

      return "/app.js";
    },
  }));

  assert.equal(renderTrace(frames, new Map([["/app.js", long(30000)]])), null);
  // Three frames reach the limit; each reads its asset at most a few times.
  assert.ok(mapped < 20, `read ${mapped} times`);
  assert.equal(renderTrace(frames.slice(0, 2), new Map([["/app.js", long(30000)]])).split("\n").length, 2);
});

test("the length limit counts newlines only between frames", async () => {
  const { renderTrace } = await import("../../../dashboard/trace.js");

  for (const [length, fits] of [[65535, true], [65536, true], [65537, false]]) {
    const stack = "a".repeat(1000) + "\n" + "b".repeat(length - 1001);
    assert.equal(stack.length, length);
    assert.equal(renderTrace(stackFrames(stack), new Map()), fits ? stack : null);
  }
});

const long = JSON.stringify({ version: 3, sources: ["a.ts"], names: ["n".repeat(60000)], mappings: "AAAAA" });
const NOTE = /too long to show/;

// The panel on a minimal DOM, with the last rendered trace and its controls.
async function openPanel(t, stack, fetch) {
  const { attach } = await import("../../../dashboard/sourcemaps.js");
  const previous = { indexedDB: globalThis.indexedDB, document: globalThis.document };
  t.after(() => {
    globalThis.document = previous.document;
    globalThis.indexedDB = previous.indexedDB;
  });
  const nodes = [];
  globalThis.indexedDB = new IDBFactory();
  globalThis.document = {
    createElement(tag) {
      const node = {
        tag,
        listeners: {},
        append(child) {
          this.value ??= child?.value;
        },
        setAttribute() {},
        addEventListener(name, listener) {
          this.listeners[name] = listener;
        },
        querySelector() {
          return this;
        },
      };
      nodes.push(node);

      return node;
    },
  };
  t.mock.method(globalThis, "fetch", fetch);
  const panel = {
    text: null,
    open: () => attach({ projectId: 1, release: "abc", stack, container: document.createElement("section"), onChange: (text) => {
      panel.text = text;
    } }),
    status: () => nodes.filter((node) => node.className === "source-map-status").map((node) => node.textContent).join("|"),
    ready: () => t.waitFor(() => assert.match(panel.status(), /loaded|import its|unavailable/)),
    async import(asset, text) {
      nodes.find((node) => node.tag === "select").value = asset;
      const input = nodes.find((node) => node.tag === "input");
      input.files = [{ size: text.length, text: async () => text }];
      await input.listeners.change();
    },
    click: (label) => nodes.find((node) => node.tag === "button" && node.textContent === label).listeners.click(),
  };

  return panel;
}

test("the note about a long trace always matches what is rendered", async (t) => {
  const stack = Array(100).fill("at /app.js:1:1").join("\n");
  const panel = await openPanel(t, stack, async () => Response.json({ map: long }));
  panel.open();
  await panel.ready();
  assert.equal(panel.text, stack);
  assert.match(panel.status(), NOTE);

  await panel.import("/app.js", plainMap);
  assert.match(panel.text, /a\.ts:1:1/);
  assert.doesNotMatch(panel.status(), NOTE);

  await panel.click("Forget selected map");
  assert.equal(panel.text, stack);
  assert.match(panel.status(), NOTE);
  assert.match(panel.status(), /forgotten/);
});

test("the note also shows when the user acts before the lookup ends", async (t) => {
  const stack = "at /local.js:1:1\n" + Array(100).fill("at /app.js:1:1").join("\n");
  const answer = Promise.withResolvers();
  const panel = await openPanel(t, stack, async (_, init) =>
    JSON.parse(init.body).asset === "/app.js" ? answer.promise : Response.json({ map: null }));
  panel.open();
  await panel.import("/local.js", plainMap);
  assert.match(panel.text, /a\.ts:1:1/);
  assert.doesNotMatch(panel.status(), NOTE);

  answer.resolve(Response.json({ map: long }));
  await t.waitFor(() => assert.match(panel.status(), NOTE));
  assert.equal(panel.text, stack);
  assert.match(panel.status(), /Saved locally/);
});

test("maps that the owner imported have no limits", async (t) => {
  const stack = Array(100).fill("at /app.js:1:1").join("\n");
  const expanding = JSON.stringify({
    version: 3, sources: Array(1024).fill("x.ts"), sourceRoot: "a/".repeat(5000), names: [], mappings: "AAAA",
  });
  // Published too, but the local map takes its place.
  const panel = await openPanel(t, stack, async () => Response.json({ map: long }));
  panel.open();
  await panel.ready();

  for (const local of [long, expanding]) {
    await panel.import("/app.js", local);
    assert.ok(panel.text.length > 65536 * 2);
    assert.equal(panel.text.split("\n").length, 100);
    assert.doesNotMatch(panel.status(), NOTE);
  }
});
