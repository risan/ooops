import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { runCleanup } from "../src/cleanup";
import { DAY_MS, NOON, adminRequest, call, createProject, ingest, item, login, resetAll } from "./helpers";

let cookie: string;

beforeEach(async () => {
  await resetAll();
  cookie = await login();
});

const path = "/api/admin/source-maps";
const map = { version: 3, sources: ["src/app.ts"], names: [], mappings: "AAAA", file: "app.js" };

function maps(method: string, body: unknown, config: Env = env) {
  return call(adminRequest(method, path, { cookie, body }), config);
}

it("publishes immutable metadata to an exact authenticated scope and keeps it past 30 days", async () => {
  const { id } = await createProject("web");
  const other = await createProject("other");
  const scope = { project_id: id, release: "abc", asset: "/js/app.js?v=2" };
  const body = { ...scope, map: { ...map, sourcesContent: ["secret source"], extension: "unused" } };

  for (const method of ["PUT", "POST"]) {
    expect((await call(adminRequest(method, path, { body }))).status).toBe(401);
    expect((await call(adminRequest(method, path, { cookie, origin: null, body }))).status).toBe(403);
  }

  expect((await maps("PUT", body)).status).toBe(200);
  expect((await maps("PUT", body)).status).toBe(200);
  expect((await maps("PUT", { ...scope, map: { ...map, mappings: "CAAA" } })).status).toBe(409);
  const response = await maps("POST", scope);
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  const result = await response.json<{ map: string }>();
  expect(JSON.parse(result.map)).toEqual(map);

  for (const mismatch of [{ project_id: other.id }, { release: "new" }, { asset: "/app.js?v=2" }, { asset: "/js/app.js" }]) {
    expect(await (await maps("POST", { ...scope, ...mismatch })).json()).toEqual({ map: null });
  }

  expect((await maps("PUT", { ...body, asset: "/js/other.js" })).status).toBe(400);
  expect((await maps("PUT", { ...body, release: "" })).status).toBe(400);
  expect((await maps("PUT", { ...body, map: { ...map, mappings: "x".repeat(1_510_000) } })).status).toBe(413);
  for (const config of [{ ...env, DAILY_WRITE_BUDGET: "1" }, { ...env, STORAGE_SOFT_BYTES: "1" }]) {
    expect((await maps("PUT", body, config)).status).toBe(200);
    expect((await maps("PUT", { ...body, release: "new" }, config)).status).toBe(429);
    expect((await maps("PUT", { ...scope, map: { ...map, mappings: "CAAA" } }, config)).status).toBe(409);
  }

  await runCleanup(env, Date.UTC(2026, 11, 21, 3), NOON + 31 * DAY_MS);
  expect(await (await maps("POST", scope)).json()).toEqual(result);
});

it("identifies bot-only issues, preserves mixed and unknown traffic and returns bounded context", async () => {
  const { key } = await createProject("web");
  const sample = {
    user_agent: "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm) Chrome/136.0.0.0",
    display: { viewport: [900, 500], screen: [-1, 1] },
    breadcrumbs: [{ ts: NOON, category: "click", message: "button" }, null, { ts: 0, message: {} }],
  };
  const list = async (filter: string) => {
    const response = await call(adminRequest("GET", "/api/admin/issues?project_id=all&" + filter, { cookie }));

    return response.json<{ total: number; issues: { id: number; traffic: number }[] }>();
  };

  await ingest(key, [item({ sample }), item({ fp: "12345678" })]);
  const bots = await list("bots=only");
  expect(bots.total).toBe(1);
  expect((await list("bots=hide")).total).toBe(1);
  const url = "/api/admin/issues/" + bots.issues[0]!.id;
  const detail = () => call(adminRequest("GET", url, { cookie })).then(r => r.json());
  expect(await detail()).toMatchObject({
    samples: [{ context: { bot: "bingbot", browser: "Chrome 136.0.0.0", viewport: "900 × 500" }, breadcrumbs: [sample.breadcrumbs[0]] }],
  });
  const patch = (body: unknown) => call(adminRequest("PATCH", url, { cookie, body }));
  expect((await patch({ fix_ref: "https://example.test" })).status).toBe(400);
  expect((await patch({ fix_ref: "owner/project#47" })).status).toBe(200);
  await patch({ status: "resolved" });
  await ingest(key, [item({ sample: { user_agent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3) Mobile Version/18.3 Safari/605" } })], env, { release: "next" });
  expect((await list("bots=only")).total).toBe(0);
  expect((await list("bots=hide")).total).toBe(2);
  await ingest(key, [item({ fp: "87654321" })], env, { release: "next" });
  expect((await list("release=next")).total).toBe(2);
  const regressed = await list("regressions=1&release=next");
  expect(regressed.issues.map(({ id }) => id)).toEqual([bots.issues[0]!.id]);
  expect(regressed.total).toBe(1);
  expect(await detail()).toMatchObject({
    issue: { traffic: 3, status: "open", first_release: "1.0.0", last_release: "next", regressed_at: NOON, fix_ref: "owner/project#47" },
    samples: expect.arrayContaining([expect.objectContaining({ context: { browser: "Safari 18.3", os: "iOS 18.3", device: "Mobile" } })]),
  });
});

it("upgrades populated 0001 data and preserves unknown traffic from old Worker upserts", async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, 1));
  const { id, key } = await createProject("legacy");
  const oldWriter = env.DB.prepare(
    `INSERT INTO issues (project_id, fingerprint, level, message, count, first_seen, last_seen, last_release)
     VALUES (?, ?, 'error', 'example', 1, ?, ?, 'legacy')
     ON CONFLICT(project_id, fingerprint) DO UPDATE SET count = count + excluded.count, last_seen = excluded.last_seen`,
  );
  const agents = ["bingbot", ["bingbot"], "x".repeat(300) + "bot", undefined, "Chrome"];

  for (const [index, user_agent] of agents.entries()) {
    await oldWriter.bind(id, String(index).padStart(8, "0"), NOON, NOON).run();
    await env.DB.prepare("INSERT INTO samples(issue_id, slot, ts, data) VALUES(?, 0, ?, ?)").bind(
      index + 1, NOON, JSON.stringify({ user_agent }),
    ).run();
  }

  await env.DB.prepare("UPDATE issues SET count=2, last_release='B' WHERE id=5").run();
  await env.DB.prepare("UPDATE samples SET release='B' WHERE issue_id=5").run();
  await env.DB.prepare("INSERT INTO samples(issue_id, slot, ts, release, data) VALUES(5, 1, ?, 'A', '{}')").bind(NOON - 1).run();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  await ingest(key, [item({ fp: "00000004" })], env, { release: "C" });
  expect(await env.DB.prepare("SELECT first_release, last_release FROM issues WHERE id=5").first())
    .toEqual({ first_release: "A", last_release: "C" });
  const list = async (bots: string) => {
    const response = await call(adminRequest("GET", "/api/admin/issues?project_id=all&bots=" + bots, { cookie }));

    return response.json<{ total: number; issues: { traffic: number; first_release: string }[] }>();
  };
  expect(await list("only")).toMatchObject({ total: 1, issues: [{ traffic: 1, first_release: "legacy" }] });
  await oldWriter.bind(id, "00000000", NOON, NOON).run();
  expect((await list("hide")).total).toBe(5);
  await ingest(key, [item({ fp: "00000000", sample: { user_agent: "bingbot" } })]);
  expect((await list("only")).total).toBe(0);
});

it("never aliases an overlong release and keeps the first subsequent valid ID", async () => {
  const { key } = await createProject("app");
  const first = "a".repeat(200);
  await ingest(key, [item({ sample: { stack: "example" } })], env, { release: first + "b" });
  expect(await env.DB.prepare("SELECT release FROM samples").first()).toEqual({ release: null });
  expect(await env.DB.prepare("SELECT last_release FROM issues").first()).toEqual({ last_release: null });
  await ingest(key, [item()], env, { release: first });
  await ingest(key, [item()], env, { release: "new" });
  expect(await env.DB.prepare("SELECT first_release, last_release, count FROM issues").first())
    .toEqual({ first_release: first, last_release: "new", count: 3 });
});

it("charges two rows in the same transaction as exactly one competing map upload", async () => {
  const { id } = await createProject("maps");
  const config = { ...env, DAILY_WRITE_BUDGET: "3" };
  const results = await Promise.all(["a", "b"].map(release =>
    maps("PUT", { project_id: id, release, asset: "/app.js", map }, config),
  ));
  expect(results.map(r => r.status).sort()).toEqual([200, 429]);
  expect(await env.DB.prepare("SELECT count(*) AS n FROM source_maps").first()).toEqual({ n: 1 });
  expect(await env.DB.prepare("SELECT rows_written FROM usage_daily WHERE project_id=0").first()).toEqual({ rows_written: 2 });
});

it("rejects invalid segments before claiming an immutable path and accepts encoded filenames", async () => {
  const { id } = await createProject("metadata");
  const scope = { project_id: id, release: "one", asset: "/app.js" };

  for (const invalid of [{ mappings: "g" }, { sources: [] }, { mappings: "AAAAA" }]) {
    expect((await maps("PUT", { ...scope, map: { ...map, ...invalid } })).status).toBe(400);
  }

  expect((await maps("PUT", { ...scope, map })).status).toBe(200);

  for (const file of ["a+b.js", "cart v1.js", "résumé.js"]) {
    expect((await maps("PUT", { ...scope, asset: "/" + encodeURIComponent(file), map: { ...map, file } })).status).toBe(200);
  }
});

it("holds back the last 20 percent and keeps retries free at both aggregate map limits", async () => {
  const { id } = await createProject("limits");
  const body = { project_id: id, release: "a", asset: "/app.js", map };
  const next = { ...body, release: "b" };
  const usage = () => env.DB.prepare("SELECT rows_written FROM usage_daily WHERE project_id=0").first("rows_written");
  await maps("PUT", body);
  expect(await usage()).toBe(2);
  await env.DB.prepare("UPDATE usage_daily SET rows_written = 80").run();
  expect((await maps("PUT", next, { ...env, DAILY_WRITE_BUDGET: "100" })).status).toBe(429);
  expect(await usage()).toBe(80);
  await env.DB.prepare("UPDATE source_maps SET bytes = 33554432").run();
  expect((await maps("PUT", next)).status).toBe(429);
  expect((await maps("PUT", body)).status).toBe(200);
  await env.DB.prepare("UPDATE source_maps SET bytes = 100").run();
  await env.DB.prepare(
    `WITH RECURSIVE batch(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM batch WHERE n < 1499)
     INSERT INTO source_maps SELECT ?, 'seed', '/' || n, ?, 100, '{}' FROM batch`,
  ).bind(id, NOON).run();
  expect((await maps("PUT", next)).status).toBe(429);
  expect((await maps("PUT", body)).status).toBe(200);
  expect((await maps("PUT", { ...body, map: { ...map, mappings: "CAAA" } })).status).toBe(409);
  // Only the first refusal by a full store writes: the backlog flag and its record.
  expect(await usage()).toBe(82);

  await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(id).run();
  expect(await (await maps("POST", body)).json()).toEqual({ map: null });
  await runCleanup(env, Date.UTC(2026, 11, 20, 3), NOON);
  expect(await env.DB.prepare("SELECT count(*) FROM source_maps").first("count(*)")).toBe(0);
});

it("checks large mapping streams for invalid digits and truncated encodings", async () => {
  const { id } = await createProject("bundles");
  const scope = { project_id: id, release: "bundle", asset: "/app.js" };
  const mappings = "AAAA" + ",CAAC".repeat(280000);

  for (const tail of [",CAAg", ",CAAg;A", ",CAAg,A", ",AAA!"]) {
    expect((await maps("PUT", { ...scope, map: { ...map, mappings: mappings + tail } })).status).toBe(400);
  }

  expect((await maps("PUT", { ...scope, map: { ...map, mappings } })).status).toBe(200);
});
