import test from "node:test";
import assert from "node:assert/strict";
import { glob, readFile } from "node:fs/promises";
import { effectScope, nextTick, ref } from "vue";
import { session, api } from "../../../dashboard/api.js";
import { clearFilters, filters, showRelease, useResource } from "../../../dashboard/data.js";

test("dashboard treats event values as text under the production CSP", async () => {
  const source = new URL("../../../dashboard/", import.meta.url);
  let files = 0;
  for await (const file of glob("**/*.{vue,js,html}", { cwd: source, exclude: ["node_modules/**"] })) {
    const content = await readFile(new URL(file, source), "utf8");
    assert.doesNotMatch(content, /v-html|innerHTML|insertAdjacentHTML|outerHTML|document\.write|setAttribute\(["']style|:style=/i, file);
    files++;
  }

  assert.ok(files > 0);
});

test("changing filters discards a slow response for the previous project", async (t) => {
  const scope = effectScope();
  t.after(() => scope.stop());
  const first = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (path) =>
    path === "/one" ? first.promise : Response.json({ name: "second" }),
  );

  const path = ref("/one");
  const { data } = scope.run(() => useResource(path));
  path.value = "/two";
  await nextTick();
  await t.waitFor(() => data.value?.name === "second");
  first.resolve(Response.json({ name: "first" }));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(data.value.name, "second");
});

test("an Access redirect stops further requests until the user reconnects", async (t) => {
  session.mode = "access";
  t.after(() => {
    session.mode = null;
    session.problem = null;
  });

  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 302 }));
  await assert.rejects(api("PATCH", "/api/admin/issues/1", { status: "resolved" }), /reconnect/i);
  assert.equal(fetch.mock.calls[0].arguments[1].redirect, "manual");
  assert.equal(session.problem, "expired");
  await assert.rejects(api("GET", "/api/admin/projects"), /reconnect/i);
  assert.equal(fetch.mock.callCount(), 1);
});

test("optional map failures preserve a loaded issue but still honor Access redirects", async (t) => {
  session.mode = "access";
  t.after(() => {
    session.mode = null;
    session.problem = null;
  });

  const request = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("unavailable");
  });
  const read = () => api("POST", "/api/admin/source-maps", {}, { optional: true, signal: AbortSignal.timeout(5000) });
  await assert.rejects(read(), /reach Ooops/);
  assert.equal(session.problem, null);
  assert.ok(request.mock.calls[0].arguments[1].signal);
  request.mock.mockImplementation(async () => new Response("unavailable", { status: 502 }));
  await assert.rejects(read(), /unexpected/);
  assert.equal(session.problem, null);
  request.mock.mockImplementation(async () => new Response(null, { status: 302 }));
  await assert.rejects(read(), /reconnect/);
  assert.equal(session.problem, "expired");
});

test("a release on an issue page opens the list of its project with only that filter", (t) => {
  const stored = new Map();
  globalThis.localStorage = { setItem: (key, value) => stored.set(key, value) };
  globalThis.location = { hash: "#/issue/7" };
  t.after(() => {
    delete globalThis.localStorage;
    delete globalThis.location;
  });
  Object.assign(filters.value, { project: "all", q: "old", level: "info", bots: "hide", environment: "qa", regressed: true, offset: 50, sort: "count" });
  showRelease(3, "v1");
  const empty = { level: "", bots: "all", environment: "", regressed: false, q: "", offset: 0, sort: "count", project: "3" };
  assert.deepEqual({ ...filters.value }, { ...empty, release: "v1", status: "" });
  assert.equal(stored.get("snag.project"), "3");
  assert.equal(location.hash, "#/issues");

  clearFilters();
  assert.deepEqual({ ...filters.value }, { ...empty, release: "", status: "open" });
});
