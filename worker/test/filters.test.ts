import { applyD1Migrations, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import { NOON, adminRequest, call, countingEnv, createProject, ingest, issueRow, item, login, resetAll, setNow } from "./helpers";

const OTHER = "aaaaaaaaaaaaaaaa";
let web: { id: number; key: string };
let cookie: string;

beforeEach(async () => {
  await resetAll();
  web = await createProject("web");
  cookie = await login();
});

type List = { total: number; counts: Record<string, number>; environments: string[]; releases: string[]; issues: { fingerprint: string; environments: string[] }[] };

async function list(filter = "", project: number | string = "all") {
  const response = await call(adminRequest("GET", `/api/admin/issues?project_id=${project}&${filter}`, { cookie }));
  expect(response.status).toBe(200);

  return response.json<List>();
}

const send = (environment: unknown, fp?: string, key = web.key) => ingest(key, [item(fp ? { fp } : {})], env, { environment });
const stored = async () => JSON.parse(String((await issueRow(web.id, "0123456789abcdef"))!.environments));

it("stores each environment of an issue once, in the row that is written anyway", async () => {
  await send("production");
  await send("staging");
  // A waiting alert mark would add its index entry.
  await env.DB.prepare("UPDATE issues SET alert = NULL").run();
  const counted = countingEnv();
  await ingest(web.key, [item()], counted, { environment: "production" });
  expect(await stored()).toEqual(["production", "staging"]);
  expect(counted.rowsWritten()).toBe(3);

  for (const environment of [null, "", 7, undefined]) {
    await send(environment);
  }

  expect(await stored()).toEqual(["production", "staging"]);
});

it("keeps odd names as they are, and at most 10", async () => {
  const odd = `a","b' \\ \n é`;
  await send(odd);
  expect(await stored()).toEqual([odd]);
  expect((await list(new URLSearchParams({ environment: odd }).toString())).total).toBe(1);
  expect((await list("environment=b")).total).toBe(0);

  for (let index = 1; index < 12; index += 1) {
    await send(`preview-${index}`);
  }

  expect(await stored()).toEqual([odd, ...Array.from({ length: 9 }, (_, index) => `preview-${index + 1}`)]);
});

it("ignores a name over 200 characters instead of cutting it", async () => {
  await send("a".repeat(201));
  expect(await stored()).toEqual([]);
  await send("a".repeat(200));
  expect(await stored()).toEqual(["a".repeat(200)]);
});

it("filters the list, its total and its counts, and names all environments of the project", async () => {
  const api = await createProject("api");
  await send("production");
  await send("staging");
  await send("staging", OTHER);
  await send(null, "bbbbbbbbbbbbbbbb");
  await send("qa", OTHER, api.key);

  const all = await list();
  expect(all.total).toBe(4);
  expect(all.environments).toEqual(["staging", "production", "qa"]);

  const production = await list("environment=production&status=open");
  expect(production).toMatchObject({ total: 1, counts: { open: 1, resolved: 0, ignored: 0 }, environments: ["staging", "production", "qa"] });
  expect(production.issues[0]).toMatchObject({ fingerprint: "0123456789abcdef", environments: ["production", "staging"], count: 2 });

  expect(await list("environment=qa", web.id)).toMatchObject({ total: 0, environments: ["staging", "production"] });
  expect((await list("environment=", web.id)).total).toBe(3);
});

it("shows the environments of one issue", async () => {
  await send("production");
  const { id } = (await issueRow(web.id, "0123456789abcdef"))!;
  const response = await call(adminRequest("GET", `/api/admin/issues/${id}`, { cookie }));

  expect((await response.json<{ issue: object }>()).issue).toMatchObject({ environments: ["production"] });
});

it("fills the environments of older issues from their samples", async () => {
  await reset();
  const index = env.TEST_MIGRATIONS.findIndex(({ name }) => name.startsWith("0006"));
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.slice(0, index));
  const issue = "INSERT INTO issues (id, project_id, fingerprint, level, message, count, first_seen, last_seen) VALUES (?1, 1, ?1, 'error', 'm', 1, 1, 1)";
  const sample = "INSERT INTO samples (issue_id, slot, ts, environment, data) VALUES (?, ?, 1, ?, '{}')";
  await env.DB.batch([
    ...[1, 2, 3].map((id) => env.DB.prepare(issue).bind(id)),
    ...[[1, 0, "production"], [1, 1, "staging"], [1, 2, "production"], [2, 0, null]].map((row) => env.DB.prepare(sample).bind(...row)),
  ]);
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  const { results } = await env.DB.prepare("SELECT environments FROM issues ORDER BY id").all<{ environments: string }>();

  expect(results.map((row) => JSON.parse(row.environments).sort())).toEqual([["production", "staging"], [], []]);
});

it("names the releases of the project for the filter, newest first", async () => {
  const api = await createProject("api");
  const report = (key: string, fp: string, release: string | null, minute: number) => {
    setNow(NOON + minute * 60_000);

    return ingest(key, [item({ fp })], env, { release });
  };

  await report(web.key, OTHER, "v1", 0);
  await report(web.key, "bbbbbbbbbbbbbbbb", "v2", 1);
  await report(web.key, "cccccccccccccccc", null, 2);
  await report(api.key, OTHER, "api-7", 3);
  await report(web.key, "bbbbbbbbbbbbbbbb", "v3", 4);
  // An old tab still sends the first release.
  await report(web.key, OTHER, "v1", 5);

  expect((await list("", web.id)).releases).toEqual(["v1", "v3", "v2"]);
  expect((await list("release=v2&status=resolved", web.id))).toMatchObject({ total: 0, counts: { open: 1 }, releases: ["v1", "v3", "v2"] });
  expect((await list()).releases).toEqual(["v1", "v3", "api-7", "v2"]);

  for (let index = 0; index < 25; index += 1) {
    await report(api.key, `${index + 10}aaaaaaaa`, `build-${index}`, 10 + index);
  }

  const { releases } = await list("", api.id);
  expect(releases).toHaveLength(20);
  expect(releases[0]).toBe("build-24");
});
