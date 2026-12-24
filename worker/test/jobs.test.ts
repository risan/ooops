import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { composeJobs } from "../src/alert-mail";
import worker from "../src/index";
import { jobReport, runJobAlerts } from "../src/jobs";
import { DAY_MS, NOON, adminRequest, call, countingEnv, createProject, ingest, ingestRequest, item, login, resetAll, setNow } from "./helpers";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAILY = 24 * 60;
// A daily job is late after an hour.
const LATE = NOON + DAY_MS + HOUR;

type Mail = { subject: string; text: string; html: string };

let web: { id: number; key: string };
let mails: Mail[];
let send: () => Promise<void>;

beforeEach(async () => {
  await resetAll();
  web = await createProject("web");
  mails = [];
  send = async () => {};
});

// A fake binding: no test can reach a real mailbox.
function mailEnv(overrides: Partial<Env> = {}): Partial<Env> {
  const EMAIL = {
    async send(mail: Mail) {
      await send();
      mails.push(mail);
    },
  } as unknown as SendEmail;

  return { EMAIL, ALERT_EMAIL: "owner@example.test", ALERT_FROM: "alerts@example.test", ...overrides };
}

function run(at: number, overrides: Partial<Env> = {}) {
  setNow(at);

  return runJobAlerts({ ...env, ...mailEnv(overrides) });
}

async function report(name: unknown = "digest", every: unknown = DAILY, { key = web.key, envValue = env, ...extra }: { key?: string; envValue?: Env; [field: string]: unknown } = {}) {
  const response = await call(ingestRequest(key, { environment: "production", sdk: "ooops-js/0.2.0", job: { name, every }, ...extra }), envValue);

  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}

const jobs = async () => (await env.DB.prepare("SELECT * FROM jobs ORDER BY project_id, name").all()).results;
const usage = () => env.DB.prepare("SELECT rows_written, items, client FROM usage_daily WHERE project_id = ?").bind(web.id).first();

describe("a report of a job", () => {
  it("starts the watch, and a later one moves it", async () => {
    const counted = countingEnv();
    expect(await report(" digest ", DAILY, { envValue: counted })).toEqual({ status: 202, body: { accepted: 1 } });
    expect(await jobs()).toEqual([{ project_id: web.id, name: "digest", every: DAILY, last_at: NOON, due_at: LATE, environment: "production", quiet_until: 0 }]);
    expect(await usage()).toEqual({ rows_written: 2, items: 1, client: 2000 });
    expect(counted.rowsWritten()).toBeLessThanOrEqual(2);

    setNow(NOON + HOUR);
    await report("digest", 30);
    expect(await jobs()).toMatchObject([{ every: 30, last_at: NOON + HOUR, due_at: NOON + HOUR + 40 * MINUTE }]);
    expect(await usage()).toMatchObject({ rows_written: 4, items: 2 });
  });

  it.each([
    ["no name", { job: { every: 60 } }],
    ["an empty name", { job: { name: " ", every: 60 } }],
    ["a long name", { job: { name: "x".repeat(101), every: 60 } }],
    ["too short a time", { job: { name: "x", every: 4 } }],
    ["too long a time", { job: { name: "x", every: 44_641 } }],
    ["a part of a minute", { job: { name: "x", every: 7.5 } }],
    ["no job", { job: null }],
    ["items too", { items: [] }],
  ])("is refused with %s", async (_name, fields) => {
    expect((await report("x", 60, fields)).status).toBe(400);
    expect(await jobs()).toEqual([]);
  });

  it("is refused for the 21st job, while the others go on", async () => {
    await Promise.all(Array.from({ length: 20 }, (_, n) => report(`job ${n}`)));
    expect((await report("one more")).status).toBe(409);
    expect((await report("job 3")).status).toBe(202);
    expect(await jobs()).toHaveLength(20);
    expect(await usage()).toMatchObject({ items: 21 });
    expect((await report("one more", DAILY, { key: (await createProject("shop")).key })).status).toBe(202);
  });

  it("is not stored from an environment that sends no emails", async () => {
    await env.DB.prepare("UPDATE projects SET alert_environments = '[\"production\"]'").run();
    expect((await report("digest", DAILY, { environment: "staging" })).body).toEqual({ accepted: 0 });
    expect(await jobs()).toEqual([]);
    await report();
    await report("other", DAILY, { environment: undefined });
    expect(await jobs()).toHaveLength(2);
  });

  it("cannot replace the live job right after the project stopped to watch staging", async () => {
    await report("digest", DAILY, { environment: "production" });
    // This copy of the Worker still has the old settings.
    await env.DB.prepare("UPDATE projects SET alert_environments = '[\"production\"]'").run();
    setNow(NOON + 1000);
    expect((await report("digest", 60, { environment: "staging" })).status).toBe(409);
    expect(await jobs()).toMatchObject([{ environment: "production", every: DAILY, last_at: NOON }]);
    expect(await usage()).toMatchObject({ items: 1 });
  });

  it("does not replace a newer one", async () => {
    const write = (every: number, at: number) => jobReport(env.DB, web.id, { name: "digest", every }, null, at).run();
    await write(60, NOON + 5);
    await write(DAILY, NOON);
    expect(await jobs()).toMatchObject([{ every: 60, last_at: NOON + 5 }]);
  });

  it("follows the daily limits", async () => {
    await env.DB.prepare("UPDATE projects SET daily_item_cap = 1").run();
    await report();
    expect((await report()).status).toBe(429);
    const shop = await createProject("shop");
    expect((await report("x", 60, { key: shop.key, envValue: { ...env, DAILY_WRITE_BUDGET: "2" } })).status).toBe(429);
    expect(await jobs()).toHaveLength(1);
  });

  it("does not bring back a deleted project", async () => {
    await report();
    const cookie = await login();
    expect((await call(adminRequest("DELETE", `/api/admin/projects/${web.id}`, { cookie }))).status).toBe(200);
    expect(await jobs()).toEqual([]);
    // Its rows count, so a delete without room for them does nothing.
    const shop = await createProject("shop");
    await Promise.all(["a", "b", "c"].map((name) => report(name, 60, { key: shop.key })));
    const tight = countingEnv({ DAILY_WRITE_BUDGET: String((await env.DB.prepare("SELECT SUM(rows_written) AS n FROM usage_daily").first<number>("n"))! + 6) });
    expect((await call(adminRequest("DELETE", `/api/admin/projects/${shop.id}`, { cookie }), tight)).status).toBe(429);
    expect(tight.rowsWritten()).toBe(0);
    expect(await jobs()).toHaveLength(3);
    await env.DB.prepare("DELETE FROM jobs").run();
    // Another copy of the Worker still knows the key.
    await env.DB.prepare("INSERT INTO projects (id, name, public_key, created_at) VALUES (?, 'web', ?, 0)").bind(web.id, web.key).run();
    await report();
    await env.DB.batch([env.DB.prepare("DELETE FROM projects"), env.DB.prepare("DELETE FROM jobs")]);
    expect((await report()).status).toBe(409);
    expect(await jobs()).toEqual([]);
  });
});

describe("the email about late jobs", () => {
  it("comes once, and again only after a new report", async () => {
    await report();
    expect(await run(LATE - 1)).toBe(0);
    expect(await run(LATE)).toBe(1);
    expect(mails.map(({ subject }) => subject)).toEqual(["1 job did not run in web"]);
    expect(await run(LATE + 5 * DAY_MS)).toBe(0);

    await report();
    expect(await run(LATE + 6 * DAY_MS)).toBe(0);
    expect(await run(LATE + 7 * DAY_MS)).toBe(1);
    expect(mails).toHaveLength(2);
  });

  it("names all late jobs together, and costs nothing while none is late", async () => {
    await report("a", 60);
    await report("b", 60, { key: (await createProject("shop")).key });
    await report("c");
    const counted = countingEnv(mailEnv());
    await runJobAlerts(counted);
    expect([counted.queries(), counted.rowsWritten()]).toEqual([1, 0]);

    expect(await run(NOON + 2 * HOUR)).toBe(2);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.subject).toBe("2 jobs did not run in 2 projects");
    // Two claims, two ends, and the usage row.
    expect(await env.DB.prepare("SELECT rows_written FROM usage_daily WHERE project_id = 0").first("rows_written")).toBe(5);
  });

  it("is one when two runs overlap", async () => {
    await report();
    expect((await Promise.all([run(LATE), run(LATE)])).sort()).toEqual([0, 1]);
    expect(mails).toHaveLength(1);
  });

  it("is tried again after 30 minutes when the send fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await report();
    send = async () => {
      throw new Error("no mail");
    };
    expect(await run(LATE)).toBe(0);
    send = async () => {};
    expect(await run(LATE + 29 * MINUTE)).toBe(0);
    expect(await run(LATE + 30 * MINUTE)).toBe(1);
    vi.restoreAllMocks();
  });

  it("does not silence a job that reports while the email is sent", async () => {
    await report();
    send = async () => void (await report("digest", 60));
    expect(await run(LATE)).toBe(1);
    expect(await jobs()).toMatchObject([{ quiet_until: 0, last_at: LATE }]);
    send = async () => {};
    expect(await run(LATE + 2 * HOUR)).toBe(1);
  });

  it.each([
    ["the write budget was used up", 0, 50_000, 0],
    ["the project was at its limit", 1, 10, 5000],
  ])("does not come when %s that day or the day before", async (_name, project, rows, items) => {
    await report();
    const day = Math.floor(LATE / DAY_MS);
    await env.DB.prepare("INSERT INTO usage_daily (day, project_id, rows_written, items) VALUES (?, ?, ?, ?)").bind(day, project && web.id, rows, items).run();
    expect(await run(LATE)).toBe(0);
    expect(await run(LATE + DAY_MS - HOUR)).toBe(0);
    expect(await run((day + 2) * DAY_MS)).toBe(1);
  });

  it("comes for a project that stays below its limit, however close", async () => {
    await env.DB.prepare("UPDATE projects SET daily_item_cap = 20").run();
    const items = Array.from({ length: 18 }, (_, n) => item({ fp: `aaaaaaa${n.toString(36)}`.replace(/[^0-9a-f]/g, "0") + n.toString(16).padStart(2, "0") }));
    await ingest(web.key, items);
    // Too big for the rest of the day, but a report still fits.
    expect((await ingest(web.key, items)).status).toBe(429);
    expect((await report()).status).toBe(202);
    expect(await run(LATE)).toBe(1);
  });

  it("does not come for an environment that the project no longer watches", async () => {
    await report("live");
    await report("test", DAILY, { environment: "staging" });
    await report("none", DAILY, { environment: undefined });
    await env.DB.prepare("UPDATE projects SET alert_environments = '[\"production\"]'").run();
    expect(await run(LATE)).toBe(2);
    expect(mails[0]!.text).not.toContain("test\n");
    const { jobs: list } = await (await call(adminRequest("GET", "/api/admin/jobs", { cookie: await login() }))).json<{ jobs: { name: string; late: boolean }[] }>();
    expect(list.map(({ name, late }) => [name, late])).toEqual([["live", true], ["none", true], ["test", false]]);
  });

  it("does not come after the documented restart of all jobs", async () => {
    await report();
    setNow(LATE);
    const { default: operations } = await import("../../docs/operations.md?raw");
    const statements = /```sql\n(DELETE FROM jobs[^`]+)```/.exec(operations)![1]!.replace("unixepoch() * 1000", String(LATE)).trim().split("\n");
    const restart = async () => void (await env.DB.batch(statements.map((sql) => env.DB.prepare(sql))));
    await report("odd", 119);
    await restart();
    expect(await jobs()).toMatchObject([{ due_at: LATE + DAY_MS + HOUR }, { due_at: LATE + 130.9 * MINUTE }]);
    expect(await run(LATE)).toBe(0);
    expect(await run(LATE + DAY_MS + HOUR)).toBe(2);
    // The ones that had their email stay silent, and jobs without a project go.
    await restart();
    expect(await run(LATE + 5 * DAY_MS)).toBe(0);
    await env.DB.prepare("DELETE FROM projects").run();
    await restart();
    expect(await jobs()).toEqual([]);
  });

  it.each([{ ALERT_EMAIL: "" }, { EMAIL: undefined }, { ALERT_FROM: "" }])("needs the mail settings, and not only %o", async (overrides) => {
    await report();
    expect(await run(LATE, overrides)).toBe(0);
    expect(await run(LATE)).toBe(1);
  });

  it("is sent by the cron, also when the emails about issues fail", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    await report();
    setNow(LATE + 5 * MINUTE);
    const DB = new Proxy(env.DB, {
      get(db, name) {
        return name === "prepare" ? (sql: string) => {
          if (sql.includes("issues_alert")) {
            throw new Error("no database");
          }

          return db.prepare(sql);
        } : (db[name as keyof D1Database] as () => unknown).bind(db);
      },
    });
    const context = createExecutionContext();
    await worker.scheduled(createScheduledController({ scheduledTime: LATE + 5 * MINUTE, cron: "*/5 * * * *" }), { ...env, ...mailEnv({ DB }) }, context);
    await waitOnExecutionContext(context);
    expect(error).toHaveBeenCalledWith("alerts failed", expect.anything());
    expect(mails).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it("shows the name of a job as text only, and never in the subject", () => {
    const job = { project_id: 1, project_name: "web\nx", name: "<b>evil.test</b>\nhttps://evil.test", every: DAILY, last_at: Date.UTC(2026, 11, 22, 17, 5) };
    const { subject, text, html } = composeJobs([job, { ...job, name: "x", every: 90 }, { ...job, name: "y", every: 60 }, { ...job, name: "z", every: 4320 }]);
    expect(subject).toBe("4 jobs did not run in web x");
    expect(html).not.toContain("<b>");
    expect(html.replaceAll("https://errors.", "")).not.toMatch(/evil\.test|https:\/\/evil/);
    expect(text).toContain("<b>evil[.]test</b> https[:]//evil[.]test\n  web x | last good run 23 Dec, 00:05, runs every day\n");
    expect(text).toContain("runs every 90 minutes\n");
    expect(text).toContain("runs every hour\n");
    expect(text).toContain("runs every 3 days\n");
  });
});

describe("the list of jobs", () => {
  it("shows late ones first and deletes one", async () => {
    const cookie = await login();
    const list = async () => (await (await call(adminRequest("GET", "/api/admin/jobs", { cookie }))).json<{ jobs: { name: string; late: boolean }[] }>()).jobs;
    await report("a & b");
    await report("z", 60);
    setNow(NOON + 2 * HOUR);
    expect(await list()).toMatchObject([{ name: "z", late: true, project_name: "web", every: 60, last_at: NOON }, { name: "a & b", late: false }]);

    const remove = (project: unknown, name: string, options = {}) => call(adminRequest("DELETE", `/api/admin/jobs?${new URLSearchParams({ project_id: String(project), name })}`, { cookie, ...options }));
    expect((await remove(web.id, "a & b", { origin: "https://evil.test" })).status).toBe(403);
    expect((await remove(web.id, "a")).status).toBe(404);
    expect((await remove("x", "a & b")).status).toBe(404);
    expect((await remove(web.id, "a & b")).status).toBe(200);
    expect(await list()).toMatchObject([{ name: "z" }]);
    expect((await call(adminRequest("GET", "/api/admin/jobs"))).status).toBe(401);
  });
});

it("errors still arrive after the change of the batch", async () => {
  expect((await ingest(web.key, [item()])).status).toBe(202);
  expect((await ingest(web.key, [])).status).toBe(400);
});
