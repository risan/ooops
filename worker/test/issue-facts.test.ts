import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { version } from "../../client/package.json";
import { type Waiting, compose } from "../src/alert-mail";
import { NOON, adminRequest, call, countingEnv, createProject, ingest, issueRow, item, login, resetAll, setNow } from "./helpers";

const FP = "0123456789abcdef";
const MINUTE = 60_000;
const MARK = expect.stringMatching(/^[0-9A-F]{32}$/);
let web: { id: number; key: string };
let cookie: string;

beforeEach(async () => {
  await resetAll();
  web = await createProject("web");
  cookie = await login();
});

const row = async (fp = FP, project = web.id) => (await issueRow(project, fp))!;

async function admin(method: string, path: string, body?: unknown) {
  const response = await call(adminRequest(method, `/api/admin${path}`, { cookie, body }));

  return { status: response.status, body: await response.json<Record<string, any>>() };
}

async function addMap(projectId: number, release: string, createdAt: number) {
  await env.DB.prepare("INSERT INTO source_maps VALUES (?, ?, '/a.js', ?, 2, '{}')").bind(projectId, release, createdAt).run();
}

describe("page visits", () => {
  const send = (fields: Record<string, unknown>) => ingest(web.key, [item(fields)]);

  it("add up in the row that is written anyway", async () => {
    await send({ count: 40, visits: 1 });
    await env.DB.prepare("UPDATE issues SET alert = NULL").run();
    const counted = countingEnv();
    await ingest(web.key, [item({ count: 3, visits: 1 })], counted);
    await send({ count: 5, visits: 0 });

    expect(await row()).toMatchObject({ count: 48, visits: 2, visits_since: NOON });
    // The issue, its daily count and the usage.
    expect(counted.rowsWritten()).toBe(3);
  });

  it("stay unknown until a client counts them, and then say since when", async () => {
    await send({ count: 500 });
    expect(await row()).toMatchObject({ visits: null, visits_since: null });

    setNow(NOON + MINUTE);
    await send({ visits: 1 });
    setNow(NOON + 2 * MINUTE);
    await send({ visits: 1 });
    await send({});
    expect(await row()).toMatchObject({ visits: 2, visits_since: NOON + MINUTE });
  });

  it("add up when one batch names an issue twice", async () => {
    await ingest(web.key, [item({ visits: 1 }), item({ visits: 0 }), item()]);
    expect((await row()).visits).toBe(1);
  });

  it.each([-1, 2, 0.5, "1", true])("cannot be %j for one event", async (visits) => {
    expect((await send({ visits })).status).toBe(400);
  });

  it("sort the list, with unknown ones last", async () => {
    await ingest(web.key, [item({ fp: "aaaaaaaa", count: 900 }), item({ fp: "bbbbbbbb", count: 9, visits: 9 }), item({ fp: "cccccccc", count: 90, visits: 1 })]);
    const { body } = await admin("GET", "/issues?project_id=all&sort=visits");

    expect(body.issues.map(({ fingerprint, visits }: { fingerprint: string; visits: number }) => [fingerprint, visits])).toEqual([["bbbbbbbb", 9], ["cccccccc", 1], ["aaaaaaaa", null]]);
  });

  it("are in the email only when they cover every event", () => {
    const issue: Waiting = {
      id: 1, alert: "x", project_name: "web", level: "error", type: null, message: "x", count: 1200, first_seen: NOON, last_release: null, regressed_at: null,
      ignore_ended_at: null, environments: "[]", traffic: 2, grown_at: null, grown_to: null, grown_from: null, visits: 1, visits_since: NOON,
    };

    expect(compose([issue]).text).toContain("| 1,200 events in 1 page visit |");
    expect(compose([{ ...issue, visits_since: NOON + 1 }]).text).toContain("| 1,200 events |");
    expect(compose([{ ...issue, visits: null, visits_since: null }]).text).toContain("| 1,200 events |");
  });
});

describe("resolved in the next release", () => {
  const send = (release: string | null, extra: Record<string, unknown> = {}) => ingest(web.key, [item()], env, { release, ...extra });
  const resolveNext = async (id: number) => admin("PATCH", `/issues/${id}`, { status: "resolved", next_release: true });

  beforeEach(async () => {
    await send("r1");
    await env.DB.prepare("UPDATE issues SET alert = NULL").run();
    setNow(NOON + 60 * MINUTE);
  });

  it("stays resolved for every known release, and returns with the next one", async () => {
    // Live, but without any error so far.
    await addMap(web.id, "r2", NOON + 30 * MINUTE);
    const { id } = await row();
    expect(await resolveNext(id)).toEqual({ status: 200, body: { ok: true, id, status: "resolved", count: 1, ignore_until: null, ignore_count: null, resolved_after: "r2" } });
    setNow(NOON + 90 * MINUTE);

    // Pages that were opened after the resolve, but before the deploy.
    await send("r1", { age: MINUTE });
    await send("r2", { age: MINUTE });
    await send("r2");
    expect(await row()).toMatchObject({ status: "resolved", count: 4, regressed_at: null, alert: null });

    await send("r3", { age: MINUTE });
    expect(await row()).toMatchObject({ status: "open", count: 5, regressed_at: NOON + 90 * MINUTE, resolved_at: null, resolved_releases: null, alert: MARK });
    expect((await admin("GET", `/issues/${id}`)).body.issue).toMatchObject({ resolved_after: null });
  });

  it("stays resolved for an unknown release in a page from before, and returns without a release", async () => {
    await resolveNext((await row()).id);
    setNow(NOON + 70 * MINUTE);
    await send("r0", { age: 15 * MINUTE });
    expect((await row()).status).toBe("resolved");

    await send(null, { age: MINUTE });
    expect((await row()).status).toBe("open");
  });

  it("takes a sample of the event that brings it back only", async () => {
    await resolveNext((await row()).id);
    await ingest(web.key, [item({ sample: { n: 1 } })], env, { release: "r1" });
    const { sample_seq: before } = await row();
    await ingest(web.key, [item({ sample: { n: 2 } })], env, { release: "r1" });
    expect((await row()).sample_seq).toBe(before);
    await ingest(web.key, [item({ sample: { n: 3 } })], env, { release: "r9" });
    expect((await row()).sample_seq).toBe(before + 1);
  });

  it("does not know a release whose maps were uploaded a moment ago, because its deploy still runs", async () => {
    await addMap(web.id, "r2", NOON + 55 * MINUTE);
    await resolveNext((await row()).id);
    await send("r2");
    expect((await row()).status).toBe("open");
  });

  it("uses the releases of the issue's own project", async () => {
    const shop = await createProject("shop");
    await ingest(shop.key, [item()], env, { release: "s1" });
    const ids = [(await row()).id, (await row(FP, shop.id)).id];
    expect((await admin("PATCH", "/issues", { ids, status: "resolved", next_release: true })).body).toEqual({ ok: true, changed: 2 });
    expect((await row()).resolved_releases).toBe('["r1"]');
    expect((await row(FP, shop.id)).resolved_releases).toBe('["s1"]');

    await send("s1");
    expect((await row()).status).toBe("open");
  });

  it("keeps the 30 newest releases, the newest first", async () => {
    for (let n = 1; n <= 40; n += 1) {
      await addMap(web.id, `m${n}`, NOON + n * 1000);
    }

    const { id } = await row();
    await resolveNext(id);
    const releases = JSON.parse(String((await row()).resolved_releases));
    expect(releases).toHaveLength(30);
    expect(releases.slice(0, 2)).toEqual(["m40", "m39"]);
    expect((await admin("GET", "/issues?project_id=all&status=resolved")).body.issues[0].resolved_after).toBe("m40");
  });

  it("changes nothing in a project without releases", async () => {
    const shop = await createProject("shop");
    await ingest(shop.key, [item()], env, { release: null });
    const ids = [(await row()).id, (await row(FP, shop.id)).id];

    expect((await admin("PATCH", "/issues", { ids, status: "resolved", next_release: true })).status).toBe(409);
    expect((await resolveNext(ids[1]!)).status).toBe(409);
    expect((await row()).status).toBe("open");
    expect((await resolveNext(999)).status).toBe(404);
  });

  it("starts again with a normal resolve, and with another next release", async () => {
    const { id } = await row();
    await resolveNext(id);
    setNow(NOON + 80 * MINUTE);
    await admin("PATCH", `/issues/${id}`, { status: "resolved" });
    expect(await row()).toMatchObject({ resolved_at: NOON + 80 * MINUTE, resolved_releases: null });

    setNow(NOON + 90 * MINUTE);
    await resolveNext(id);
    expect(await row()).toMatchObject({ resolved_at: NOON + 90 * MINUTE, resolved_releases: '["r1"]' });
    await admin("PATCH", `/issues/${id}`, { status: "open" });
    expect(await row()).toMatchObject({ resolved_at: null, resolved_releases: null });
  });

  it.each([{ status: "open", next_release: true }, { status: "ignored", next_release: true }, { status: "resolved", next_release: false }, { status: "resolved", next_release: "r2" }])("refuses %j", async (body) => {
    expect((await admin("PATCH", `/issues/${(await row()).id}`, body)).status).toBe(400);
  });

  it("does not speak for an old release after a quiet return", async () => {
    await env.DB.prepare("UPDATE projects SET alert_environments = '[\"production\"]'").run();
    await resolveNext((await row()).id);
    await send("r2", { environment: "staging" });
    expect(await row()).toMatchObject({ status: "open", quiet: 1, alert: null });
    await send("r1", { environment: "production" });
    expect(await row()).toMatchObject({ quiet: 1, alert: null });
    await send("r2", { environment: "production" });
    expect(await row()).toMatchObject({ quiet: 0, alert: MARK, resolved_releases: null });
  });
});

describe("the client version of a project", () => {
  const client = async () => {
    const { body } = await admin("GET", "/projects");
    const { client: found, client_outdated: outdated } = body.projects[0];

    return { latest: body.latest_client, found, outdated };
  };
  const send = (sdk: unknown) => ingest(web.key, [item()], env, { sdk });

  it("is the newest one that sent something, also when an old tab comes later", async () => {
    expect(await client()).toEqual({ latest: version, found: null, outdated: false });
    await send("ooops-js/0.2.0");
    expect(await client()).toMatchObject({ found: "0.2.0", outdated: true });
    setNow(NOON + 24 * 60 * MINUTE);
    await send(`ooops-js/${version}`);
    await send("ooops-js/0.4.1");
    expect(await client()).toMatchObject({ found: version, outdated: false });
  });

  it.each(["ooops-js/999.0.0", "ooops-js/0.1", "other/0.1.0", 7, null, undefined])("ignores %j", async (sdk) => {
    await send("ooops-js/0.2.0");
    expect((await send(sdk)).status).toBe(202);
    expect(await client()).toMatchObject({ found: "0.2.0", outdated: true });
  });
});
