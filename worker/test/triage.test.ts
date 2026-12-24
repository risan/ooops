import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { runCleanup } from "../src/cleanup";
import { DAY_MS, NOON, adminRequest, call, countingEnv, createProject, ingest, issueRow, item, login, resetAll, setNow } from "./helpers";

const FP = "0123456789abcdef";
const MARK = expect.stringMatching(/^[0-9A-F]{32}$/);
let project: { id: number; key: string };
let cookie: string;

beforeEach(async () => {
  await resetAll();
  project = await createProject("web");
  cookie = await login();
});

async function patch(path: string, body: unknown) {
  const response = await call(adminRequest("PATCH", `/api/admin/issues${path}`, { cookie, body }));

  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}

const row = async (fp = FP) => (await issueRow(project.id, fp))!;
const clearAlerts = () => env.DB.prepare("UPDATE issues SET alert = NULL").run();
const recorded = async () => (await env.DB.prepare("SELECT SUM(rows_written) FROM usage_daily").first<number>("SUM(rows_written)")) ?? 0;

describe("changing many issues", () => {
  const ids = async () => (await env.DB.prepare("SELECT id FROM issues ORDER BY id").all<{ id: number }>()).results.map(({ id }) => id);

  beforeEach(async () => {
    await ingest(project.key, ["aaaaaaaa", "bbbbbbbb", "cccccccc"].map((fp) => item({ fp, count: 2 })));
  });

  it("changes only the named issues, skips unknown ones and records its writes", async () => {
    const [first, second] = await ids();
    const before = await recorded();

    expect(await patch("", { ids: [first, second, 999, first], status: "resolved" })).toEqual({ status: 200, body: { ok: true, changed: 2 } });
    expect(await row("aaaaaaaa")).toMatchObject({ status: "resolved", resolved_at: NOON, alert: null });
    expect(await row("bbbbbbbb")).toMatchObject({ status: "resolved", resolved_at: NOON, alert: null });
    expect(await row("cccccccc")).toMatchObject({ status: "open", resolved_at: null, alert: MARK });
    // Two issue rows and the usage row itself. D1 does not count the removed alert entries.
    expect((await recorded()) - before).toBe(3);
  });

  it("counts the events of each issue from its own number", async () => {
    await ingest(project.key, [item({ fp: "aaaaaaaa", count: 40 })]);
    await patch("", { ids: await ids(), status: "ignored", ignore_events: 10 });

    expect((await row("aaaaaaaa")).ignore_count).toBe(52);
    expect((await row("bbbbbbbb")).ignore_count).toBe(12);
  });

  it.each([
    ["no ids", { status: "open" }],
    ["an empty list", { ids: [], status: "open" }],
    ["over 100 ids", { ids: Array.from({ length: 101 }, (_, index) => index + 1), status: "open" }],
    ["text ids", { ids: ["1"], status: "open" }],
    ["a bad status", { ids: [1], status: "gone" }],
    ["a fix", { ids: [1], fix_ref: "abc1234" }],
    ["a fix with a status", { ids: [1], status: "resolved", fix_ref: "abc1234" }],
    ["null days", { ids: [1], status: "ignored", ignore_days: null }],
    ["a limit without ignoring", { ids: [1], status: "resolved", ignore_days: 1 }],
    ["no days", { ids: [1], status: "ignored", ignore_days: 0 }],
    ["too many days", { ids: [1], status: "ignored", ignore_days: 366 }],
    ["half an event", { ids: [1], status: "ignored", ignore_events: 1.5 }],
  ])("refuses %s", async (_name, body) => {
    expect((await patch("", body)).status).toBe(400);
    expect((await row("aaaaaaaa")).status).toBe("open");
  });

  it("needs a login and the same origin", async () => {
    const body = { ids: await ids(), status: "resolved" };

    expect((await call(adminRequest("PATCH", "/api/admin/issues", { body }))).status).toBe(401);
    expect((await call(adminRequest("PATCH", "/api/admin/issues", { cookie, body, origin: "https://evil.test" }))).status).toBe(403);
    expect((await row("aaaaaaaa")).status).toBe("open");
  });
});

describe("an ignored issue", () => {
  beforeEach(async () => {
    await ingest(project.key, [item({ sample: { n: 1 } })]);
    await clearAlerts();
  });

  const ignore = async (limits = {}) => patch(`/${(await row()).id}`, { status: "ignored", ...limits });

  it("without a limit stays ignored", async () => {
    await ignore();
    setNow(NOON + 80 * DAY_MS);
    await ingest(project.key, [item({ count: 1_000_000, sample: { n: 2 } })]);

    expect(await row()).toMatchObject({ status: "ignored", alert: null, sample_seq: 1, ignore_ended_at: null });
  });

  it("opens with the first event after its time", async () => {
    expect((await ignore({ ignore_days: 7 })).body).toMatchObject({ status: "ignored", ignore_until: NOON + 7 * DAY_MS, ignore_count: null });
    setNow(NOON + 7 * DAY_MS - 1);
    await ingest(project.key, [item({ sample: { n: 2 } })]);
    expect(await row()).toMatchObject({ status: "ignored", alert: null, sample_seq: 1 });

    const now = NOON + 7 * DAY_MS;
    setNow(now);
    await ingest(project.key, [item({ sample: { n: 3 } })]);
    expect(await row()).toMatchObject({
      status: "open", alert: MARK, sample_seq: 2, ignore_ended_at: now, ignore_until: null, ignore_count: null, regressed_at: null,
    });
  });

  it("opens with the event that reaches its number", async () => {
    await ignore({ ignore_events: 100, ignore_days: 7 });
    await ingest(project.key, [item({ count: 99, sample: { n: 2 } })]);
    expect(await row()).toMatchObject({ status: "ignored", alert: null, sample_seq: 1 });

    await ingest(project.key, [item({ sample: { n: 3 } })]);
    expect(await row()).toMatchObject({ status: "open", alert: MARK, sample_seq: 2, ignore_ended_at: NOON, ignore_until: null, ignore_count: null });

    await clearAlerts();
    await ingest(project.key, [item({ count: 500 })]);
    expect((await row()).alert).toBeNull();
  });

  it("opens once when the batches that reach its number arrive together", async () => {
    await ignore({ ignore_events: 100 });
    await Promise.all(Array.from({ length: 4 }, () => ingest(project.key, [item({ count: 30 })])));

    expect(await row()).toMatchObject({ status: "open", count: 121, alert: MARK, ignore_ended_at: NOON });
  });

  it("gets a sample when two batches reach its number that both saw it ignored", async () => {
    await ignore({ ignore_events: 100 });
    let waiting = 0;
    let release = () => {};
    const both = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Holds each batch after its reads, until the other one has read as well.
    const DB = {
      prepare: (sql: string) => env.DB.prepare(sql),
      async batch(statements: D1PreparedStatement[]) {
        const results = await env.DB.batch(statements);
        waiting += 1;

        if (waiting === 2) {
          release();
        }

        await both;

        return results;
      },
    } as unknown as D1Database;
    await Promise.all([2, 3].map((n) => ingest(project.key, [item({ count: 60, sample: { n } })], { ...env, DB })));
    expect(await row()).toMatchObject({ status: "open", sample_seq: 1 });

    await ingest(project.key, [item({ sample: { n: 4 } })]);
    expect((await row()).sample_seq).toBe(2);
  });

  it.each([
    ["ignored for more days", { ignore_days: 7 }, 1],
    ["ignored until a day that has passed", { ignore_days: 1 }, 0],
    ["ignored forever", {}, 0],
  ])("without events for 90 days is kept only while %s", async (_name, limits, left) => {
    setNow(NOON + 89 * DAY_MS);
    cookie = await login();
    expect((await ignore(limits)).status).toBe(200);
    const later = Date.UTC(2027, 2, 23, 3, 0, 0);
    setNow(later);
    await runCleanup(env, later);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM issues").first<number>("n")).toBe(left);
  });

  it("opens when only counts are stored", async () => {
    await ignore({ ignore_events: 2 });
    await env.DB.prepare("UPDATE usage_daily SET rows_written = 80 WHERE project_id = 0").run();
    await ingest(project.key, [item({ count: 2, sample: { n: 2 } })], { ...env, DAILY_WRITE_BUDGET: "100" });

    expect(await row()).toMatchObject({ status: "open", alert: MARK, sample_seq: 1 });

    // The sample that is missing comes with the next event.
    await env.DB.prepare("UPDATE usage_daily SET rows_written = 0").run();
    await ingest(project.key, [item({ sample: { n: 3 } })]);
    await ingest(project.key, [item({ sample: { n: 4 } })]);
    expect((await row()).sample_seq).toBe(2);
  });

  it("opens without an alert when it is info", async () => {
    await env.DB.prepare("UPDATE issues SET level = 'info'").run();
    await ignore({ ignore_events: 1 });
    await ingest(project.key, [item({ level: "info" })]);

    expect(await row()).toMatchObject({ status: "open", alert: null });
  });

  it.each(["open", "resolved", "ignored"])("loses its limit when it is set to %s", async (status) => {
    await ignore({ ignore_events: 1, ignore_days: 1 });
    await patch(`/${(await row()).id}`, { status });

    expect(await row()).toMatchObject({ status, ignore_until: null, ignore_count: null });
  });

  it("does not grow on the day that it opens", async () => {
    setNow(NOON + 2 * DAY_MS);
    await ignore({ ignore_events: 50 });
    await ingest(project.key, [item({ count: 200 })]);
    expect(await row()).toMatchObject({ status: "open", grown_at: null, ignore_ended_at: NOON + 2 * DAY_MS });
  });

  it.each([
    ["normally", {}],
    ["in counts-only mode", { DAILY_WRITE_BUDGET: "100" }],
  ])("never costs more rows than estimated when it opens %s", async (_name, overrides: Partial<Env>) => {
    await ignore({ ignore_events: 1 });

    if (overrides.DAILY_WRITE_BUDGET) {
      await env.DB.prepare("UPDATE usage_daily SET rows_written = 80 WHERE project_id = 0").run();
    }

    const counted = countingEnv(overrides);
    const before = await recorded();
    await ingest(project.key, [item({ sample: { n: 2 } })], counted);
    expect((await row()).status).toBe("open");
    expect((await recorded()) - before).toBeGreaterThanOrEqual(counted.batches.at(-1)!.reduce((sum, { meta }) => sum + meta.rows_written, 0));
  });
});

it("sets, changes and removes the fix of an issue", async () => {
  await ingest(project.key, [item()]);
  const path = `/${(await row()).id}`;

  for (const fix of ["owner/repo#12", "owner/repo.js@0123abc", "0123abc", null]) {
    expect(await patch(path, { fix_ref: fix })).toEqual({ status: 200, body: { ok: true } });
    expect((await row()).fix_ref).toBe(fix);
  }

  for (const fix of ["", "owner/repo", "owner/repo@main", "javascript:alert(1)", "owner/..#12", "../repo#12", "https://github.com/owner/repo/pull/1", 5, `${"a".repeat(200)}/b#1`]) {
    expect((await patch(path, { fix_ref: fix })).status).toBe(400);
  }

  expect((await patch(path, { fix_ref: "abc1234", ignore_events: 10 })).status).toBe(400);
  expect((await row()).fix_ref).toBeNull();
  expect((await patch("/999", { fix_ref: null })).status).toBe(404);
});
