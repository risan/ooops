import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { compose, plain } from "../src/alert-mail";
import { runAlerts } from "../src/alerts";
import { DAY_MS, NOON, adminRequest, call, countingEnv, createProject, ingest, issueRow, item, login, resetAll, setNow } from "./helpers";

const MINUTE = 60_000;
const FP = "0123456789abcdef";
type Mail = { from: { name: string; email: string }; to: string; subject: string; text: string; html: string };

let project: { id: number; key: string };
let mails: Mail[];
let send: (mail: Mail) => Promise<void>;

beforeEach(async () => {
  await resetAll();
  project = await createProject("web");
  mails = [];
  send = async () => {};
});

// A fake binding: no test can reach a real mailbox.
function mailEnv(overrides: Partial<Env> = {}): Partial<Env> {
  const EMAIL = {
    async send(mail: Mail) {
      await send(mail);
      mails.push(mail);
    },
  } as unknown as SendEmail;

  return { EMAIL, ALERT_EMAIL: "owner@example.test", ALERT_FROM: "alerts@example.test", ...overrides };
}

function run(at = NOON, overrides: Partial<Env> = {}) {
  setNow(at);

  return runAlerts({ ...env, ...mailEnv(overrides) }, at);
}

// The real database, except that a statement with `text` in it fails.
function failingDb(text: string): D1Database {
  return {
    prepare(sql: string) {
      if (sql.includes(text)) {
        throw new Error("no database");
      }

      return env.DB.prepare(sql);
    },
    batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
  } as unknown as D1Database;
}

const systemRows = () => env.DB.prepare("SELECT rows_written FROM usage_daily WHERE project_id = 0").first<number>("rows_written");

async function setStatus(id: number, status: string) {
  const cookie = await login();
  const response = await call(adminRequest("PATCH", `/api/admin/issues/${id}`, { cookie, body: { status } }));
  expect(response.status).toBe(200);
}

const row = async (fp = FP) => (await issueRow(project.id, fp))!;

describe("resolved issues", () => {
  beforeEach(async () => {
    await ingest(project.key, [item({ sample: { n: 1 } })]);
    setNow(NOON + 10 * MINUTE);
    await setStatus((await row()).id, "resolved");
    setNow(NOON + 20 * MINUTE);
  });

  it.each([
    ["before the resolve", 15 * MINUTE],
    ["at the moment of the resolve", 10 * MINUTE],
  ])("count events of a client that started %s and stay resolved, unmarked", async (_name, age) => {
    await ingest(project.key, [item({ count: 3 })], env, { age });

    expect(await row()).toMatchObject({ status: "resolved", count: 4, regressed_at: null, alert: null, resolved_at: NOON + 10 * MINUTE });
  });

  it.each([
    ["started after the resolve", { age: 5 * MINUTE }],
    ["sends no age", {}],
    ["sends a negative age", { age: -1 }],
    ["sends a text age", { age: "900000" }],
  ])("reopen when the client %s", async (_name, extra) => {
    await ingest(project.key, [item()], env, extra);

    expect(await row()).toMatchObject({ status: "open", regressed_at: NOON + 20 * MINUTE, resolved_at: null, alert: expect.stringMatching(/^[0-9A-F]{32}$/) });
  });

  it("reopen on any event when resolved before the migration", async () => {
    await env.DB.prepare("UPDATE issues SET resolved_at = NULL").run();
    await ingest(project.key, [item()], env, { age: 15 * MINUTE });

    expect((await row()).status).toBe("open");
  });

  it("sample old clients at most hourly and returns at once", async () => {
    await ingest(project.key, [item({ sample: { n: 2 } })], env, { age: 15 * MINUTE });
    expect((await row()).sample_seq).toBe(1);

    setNow(NOON + 61 * MINUTE);
    await ingest(project.key, [item({ sample: { n: 3 } })], env, { age: 60 * MINUTE });
    await ingest(project.key, [item({ sample: { n: 4 } })], env, { age: 60 * MINUTE });
    expect(await row()).toMatchObject({ status: "resolved", sample_seq: 2 });

    await ingest(project.key, [item({ sample: { n: 5 } })], env, { age: MINUTE });
    expect(await row()).toMatchObject({ status: "open", sample_seq: 3 });
  });

  it("keep the first resolve time when resolved again", async () => {
    await setStatus((await row()).id, "resolved");
    expect((await row()).resolved_at).toBe(NOON + 10 * MINUTE);

    // Opened between the two resolves, so it runs the code that was live then.
    await ingest(project.key, [item()], env, { age: 5 * MINUTE });
    expect((await row()).status).toBe("open");
  });
});

describe("alert marks", () => {
  it("are set once for a new issue, not for info or repeats", async () => {
    await ingest(project.key, [item(), item({ fp: "aaaaaaaa", level: "warning" }), item({ fp: "bbbbbbbb", level: "info" })]);
    const first = (await row()).alert;
    expect(first).not.toBeNull();
    expect((await row("aaaaaaaa")).alert).not.toBeNull();
    expect((await row("bbbbbbbb")).alert).toBeNull();

    await ingest(project.key, [item()]);
    expect((await row()).alert).toBe(first);
    await run();
    await ingest(project.key, [item()]);
    expect((await row()).alert).toBeNull();
  });

  it("skip a returned info issue", async () => {
    await ingest(project.key, [item({ level: "info" })]);
    await env.DB.prepare("UPDATE issues SET status = 'resolved'").run();
    await ingest(project.key, [item({ level: "info" })]);

    expect(await row()).toMatchObject({ status: "open", alert: null });
  });

  it("send one mail for two batches that arrive together", async () => {
    const responses = await Promise.all([ingest(project.key, [item()]), ingest(project.key, [item()])]);
    expect(responses.map((response) => response.status)).toEqual([202, 202]);
    expect(await row()).toMatchObject({ count: 2, alert: expect.any(String) });
    await run();
    await run(NOON + 31 * MINUTE);

    expect(mails.map((mail) => mail.subject)).toEqual(["1 new issue in web"]);
  });

  it.each(["resolved", "ignored"])("are dropped when the issue is %s", async (status) => {
    await ingest(project.key, [item()]);
    await setStatus((await row()).id, status);
    expect((await row()).alert).toBeNull();

    if (status === "ignored") {
      await ingest(project.key, [item()]);
    }

    await run();
    expect(mails).toEqual([]);
  });

  it("do not pass to another issue that gets the same id", async () => {
    await ingest(project.key, [item()]);
    const { id } = await row();
    await call(adminRequest("DELETE", `/api/admin/issues/${id}`, { cookie: await login() }));
    await ingest(project.key, [item({ fp: "bbbbbbbb", level: "info" })]);
    expect((await row("bbbbbbbb")).id).toBe(id);

    await run();
    expect(mails).toEqual([]);
  });

  it("are not sent for a deleted project, whose cached key stops working", async () => {
    await ingest(project.key, [item()]);
    await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(project.id).run();

    expect((await ingest(project.key, [item({ fp: "cccccccc" })])).status).toBe(401);
    expect(await issueRow(project.id, "cccccccc")).toBeNull();
    await run();
    expect(mails).toEqual([]);
  });

  it("stay out of the admin API", async () => {
    await ingest(project.key, [item()]);
    const response = await call(adminRequest("GET", `/api/admin/issues/${(await row()).id}`, { cookie: await login() }));

    expect((await response.json<{ issue: object }>()).issue).not.toHaveProperty("alert");
  });
});

describe("growing issues", () => {
  const today = Math.floor(NOON / DAY_MS);

  // An open issue from ten days ago, already alerted, with events on past days.
  async function known(days: Record<number, number> = { 3: 40, 8: 9000 }, fields = "status = 'open'") {
    setNow(NOON - 10 * DAY_MS);
    await ingest(project.key, [item()]);
    setNow(NOON);
    await env.DB.prepare(`UPDATE issues SET alert = NULL, ${fields}`).run();
    const { id } = await row();

    for (const [ago, count] of Object.entries(days)) {
      await env.DB.prepare("INSERT INTO issue_daily (issue_id, day, count) VALUES (?, ?, ?)").bind(id, today - Number(ago), count).run();
    }

    return id;
  }

  const events = (count: number, envValue: Env = env) => ingest(project.key, [item({ count })], envValue);

  it("get one mail at 5 times the busiest day of the last 7", async () => {
    await known();
    await events(199);
    expect(await row()).toMatchObject({ alert: null, grown_at: null });
    await events(1);
    expect(await row()).toMatchObject({ alert: expect.any(String), grown_at: NOON });
    await events(300);
    await run();
    expect(mails[0]!.subject).toBe("1 growing issue in web");
    expect(mails[0]!.text).toContain("500 events in one day, up from 40 | growing since ");

    await events(100_000);
    expect((await row()).alert).toBeNull();
  });

  it("need 100 events, also without events in the last 7 days", async () => {
    await known({ 8: 9000 });
    await events(99);
    expect((await row()).alert).toBeNull();
    await events(1);
    expect((await row()).alert).not.toBeNull();
  });

  it("do not get a mail again for a next day with as many events", async () => {
    await known();
    await events(5000);
    await run();
    setNow(NOON + DAY_MS);
    await events(24_999);
    expect((await row()).alert).toBeNull();
    await events(1);
    expect(await row()).toMatchObject({ alert: expect.any(String), grown_at: NOON + DAY_MS });
  });

  it.each([
    ["ignored", "status = 'ignored'"],
    ["only info", "level = 'info'"],
    ["new since less than a day", `first_seen = ${NOON - DAY_MS + 1}`],
    ["back since less than a day", `regressed_at = ${NOON - DAY_MS + 1}`],
  ])("get no mail when they are %s", async (_name, fields) => {
    await known({}, fields);
    await events(5000);

    expect(await row()).toMatchObject({ alert: null, grown_at: null });
  });

  it("stay resolved when old tabs send many events", async () => {
    await known({}, `status = 'resolved', resolved_at = ${NOON - 60_000}`);
    await ingest(project.key, [item({ count: 5000 })], env, { age: 120_000 });

    expect(await row()).toMatchObject({ status: "resolved", alert: null, grown_at: null });
  });

  it("do not count late events of yesterday as today", async () => {
    await known({});
    setNow(NOON - 12 * 60 * MINUTE + 1000);
    await ingest(project.key, [item({ count: 5000, first_ts: NOON - DAY_MS, last_ts: NOON - DAY_MS })]);

    expect((await row()).alert).toBeNull();
  });

  // Both batches read their issues before one of them writes.
  async function together(...counts: number[]) {
    let reads = 0;
    let release: () => void;
    const allRead = new Promise<void>((resolve) => (release = resolve));
    const DB = {
      prepare: (sql: string) => env.DB.prepare(sql),
      async batch(statements: D1PreparedStatement[]) {
        const results = await env.DB.batch(statements);
        reads += 1;

        if (reads === counts.length) {
          release();
        }

        await allRead;

        return results;
      },
    } as unknown as D1Database;
    const counted = counts.map(() => countingEnv({}, DB));
    const before = await usedRows();
    await Promise.all(counts.map((count, index) => events(count, counted[index])));

    return { estimate: (await usedRows()) - before, actual: counted.reduce((sum, one) => sum + one.rowsWritten(), 0) };
  }

  const usedRows = async () => (await env.DB.prepare("SELECT COALESCE(SUM(rows_written), 0) AS n FROM usage_daily").first<number>("n"))!;

  it.each([[60, 60], [100, 1], [1, 100], [500, 500]])("get one mail from batches of %i and %i that arrive together", async (...counts) => {
    await known({});
    const { estimate, actual } = await together(...counts);
    await run();
    await run(NOON + 31 * MINUTE);

    expect(mails.map((mail) => mail.subject)).toEqual(["1 growing issue in web"]);
    expect(estimate).toBeGreaterThanOrEqual(actual);
  });

  it("get a mail for the next day too when the first one still waits", async () => {
    await known({});
    await events(100);
    const first = (await row()).alert;
    setNow(NOON + DAY_MS);
    const counted = countingEnv();
    const before = await usedRows();
    await events(500, counted);
    expect((await row()).alert).not.toBe(first);
    expect((await usedRows()) - before).toBeGreaterThanOrEqual(counted.rowsWritten());
    await run(NOON + DAY_MS);

    expect(mails).toHaveLength(1);
    expect(mails[0]!.text).toContain("500 events in one day, up from 100 |");
  });

  it("get a second mail when they grow while the first one is sent", async () => {
    await known({});
    await events(100);
    send = async () => {
      setNow(NOON + DAY_MS);
      await events(500);
    };
    await run();
    send = async () => {};
    await run(NOON + DAY_MS + MINUTE);

    expect(mails.map((mail) => mail.text.match(/[\d,]+ events in one day, up from \d+/)![0])).toEqual([
      "100 events in one day, up from 0",
      "500 events in one day, up from 100",
    ]);
  });

  it("keep the number they were compared with", async () => {
    const id = await known({ 1: 20 });
    await events(100);
    await env.DB.prepare("UPDATE issue_daily SET count = 520 WHERE issue_id = ? AND day = ?").bind(id, today - 1).run();
    await run();

    expect(mails[0]!.text).toContain("100 events in one day, up from 20 |");
  });

  it("wait when only counts are stored", async () => {
    await known({});
    await env.DB.prepare("INSERT INTO usage_daily (day, project_id, rows_written) VALUES (?, 0, 8)").bind(today).run();
    await events(5000, { ...env, DAILY_WRITE_BUDGET: "10" });

    expect(await row()).toMatchObject({ count: 5001, alert: null });
  });

  it("come back as returned after they were resolved", async () => {
    const id = await known({});
    await events(5000);
    await setStatus(id, "resolved");
    setNow(NOON + MINUTE);
    await events(1);
    await run(NOON + MINUTE);

    expect(mails.map((mail) => mail.subject)).toEqual(["1 issue came back in web"]);
  });

  it("cost two rows more, which the write estimate includes", async () => {
    await known({});
    const counted = countingEnv();
    const before = await usedRows();
    await events(5000, counted);
    const estimate = (await usedRows()) - before;

    expect((await row()).alert).not.toBeNull();
    expect([counted.rowsWritten(), estimate]).toEqual([5, 6]);
  });

  it("are checked for a full batch of 50 issues", async () => {
    const fps = Array.from({ length: 50 }, (_, index) => (index + 1).toString(16).padStart(16, "0"));
    setNow(NOON - 10 * DAY_MS);
    await ingest(project.key, fps.map((fp) => item({ fp })));
    setNow(NOON);
    await env.DB.prepare("UPDATE issues SET alert = NULL").run();
    const response = await ingest(project.key, fps.map((fp) => item({ fp, count: 100 })));

    expect(response.status).toBe(202);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM issues WHERE grown_at = ?").bind(NOON).first<number>("n")).toBe(50);
  });
});

describe("the alert run", () => {
  const seed = (n: number) =>
    env.DB.prepare(
      `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ?1)
       INSERT INTO issues (project_id, fingerprint, level, message, count, first_seen, last_seen, alert)
       SELECT ?2, printf('%016x', i), 'error', 'm' || i, 1, ?3, ?3 + i, hex(randomblob(16)) FROM s`,
    ).bind(n, project.id, NOON).run();
  const marked = () => env.DB.prepare("SELECT COUNT(*) AS n FROM issues WHERE alert IS NOT NULL").first<number>("n");

  it("sends new and returned issues together and records its writes", async () => {
    await ingest(project.key, [item(), item({ fp: "aaaaaaaa", type: null, message: "slow" })], env, { release: "abc1234" });
    await run();
    await setStatus((await row()).id, "resolved");
    await ingest(project.key, [item()]);
    await ingest(project.key, [item({ fp: "bbbbbbbb", message: "other", sample: { user_agent: "bingbot" } })]);
    const counted = countingEnv(mailEnv());
    const recorded = () => env.DB.prepare("SELECT rows_written FROM usage_daily WHERE project_id = 0").first<number>("rows_written");
    const before = (await recorded())!;
    setNow(NOON + 30 * MINUTE);
    await runAlerts(counted, NOON + 30 * MINUTE);

    expect(mails[0]).toMatchObject({ from: { name: "Ooops!", email: "alerts@example.test" }, to: "owner@example.test", subject: "2 new issues in web" });
    expect(mails[0]!.text).toContain("release abc1234");
    expect(mails[1]!.subject).toBe("1 new issue, 1 came back in web");
    expect(mails[1]!.text).toContain("CAME BACK  TypeError: x is undefined\n  web | error | 2 events | came back ");
    expect(mails[1]!.text).toContain(`https://errors.risanb.com/#/issue/${(await row()).id}`);
    expect(mails[1]!.text).toContain("likely bot");
    expect(await marked()).toBe(0);
    expect((await recorded())! - before).toBeGreaterThanOrEqual(counted.rowsWritten());
  });

  it("is one read and no write when nothing waits", async () => {
    await ingest(project.key, [item({ level: "info" })]);
    const counted = countingEnv(mailEnv());
    await runAlerts(counted, NOON);

    expect([mails.length, counted.queries(), counted.rowsWritten()]).toEqual([0, 1, 0]);
  });

  it("sends at most one mail per 30 minutes", async () => {
    await ingest(project.key, [item()]);
    await run();
    await ingest(project.key, [item({ fp: "aaaaaaaa" })]);
    await run(NOON + 25 * MINUTE);
    expect(mails).toHaveLength(1);
    await run(NOON + 30 * MINUTE);
    expect(mails).toHaveLength(2);
  });

  it("lists 20 of up to 200 issues and keeps the rest for the next mail", async () => {
    await seed(230);
    await run();
    expect(mails[0]!.subject).toBe("200 new issues in web");
    expect(mails[0]!.text.match(/#\/issue\//g)).toHaveLength(20);
    expect(mails[0]!.html.match(/#\/issue\/\d+/g)).toEqual(mails[0]!.text.match(/#\/issue\/\d+/g));
    expect(new Set(mails[0]!.html.match(/#\/issue\/\d+/g)).size).toBe(20);
    expect(mails[0]!.html).toContain("And 180 more issues");
    expect(mails[0]!.html).toContain('href="https://errors.risanb.com/#/issues/all"');
    expect(mails[0]!.text).toContain("And 180 more: https://errors.risanb.com/#/issues/all");
    expect(mails[0]!.text).toContain("And 180 more: https://errors.risanb.com/#/issues");
    expect(await marked()).toBe(30);
    await run(NOON + 30 * MINUTE);
    expect(await marked()).toBe(0);
  });

  it("keeps the marks when the send fails and tries again after the interval", async () => {
    await ingest(project.key, [item()]);
    send = async () => {
      throw new Error("mail down");
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await run()).toEqual({ sent: 0, rowsWritten: 1 });
    log.mockRestore();
    expect(await marked()).toBe(1);
    expect(await systemRows()).toBe(2);

    send = async () => {};
    await run(NOON + 5 * MINUTE);
    expect(mails).toHaveLength(0);
    await run(NOON + 30 * MINUTE);
    expect(mails).toHaveLength(1);
    expect(await marked()).toBe(0);
  });

  it("records its writes when clearing the marks fails", async () => {
    await ingest(project.key, [item()]);
    await expect(run(NOON, { DB: failingDb("SET alert = NULL WHERE alert IN") })).rejects.toThrow("no database");

    expect(mails).toHaveLength(1);
    expect(await systemRows()).toBe(2);
  });

  it("does not read the waiting issues again before the interval has passed", async () => {
    await seed(230);
    await run();
    let rowsRead = 0;
    const DB = {
      prepare: (sql: string) => ({
        bind: (...values: unknown[]) => ({
          async all() {
            const result = await env.DB.prepare(sql).bind(...values).all();
            rowsRead += result.meta.rows_read;

            return result;
          },
        }),
      }),
    } as unknown as D1Database;
    await run(NOON + 25 * MINUTE, { DB });

    expect(await marked()).toBe(30);
    expect(rowsRead).toBeLessThanOrEqual(2);
  });

  it("keeps an issue that returned during the send", async () => {
    await ingest(project.key, [item()]);
    const { id } = await row();
    send = async () => {
      await setStatus(id, "resolved");
      await ingest(project.key, [item()]);
    };
    await run();
    expect(await marked()).toBe(1);

    send = async () => {};
    await run(NOON + 30 * MINUTE);
    expect(mails[1]!.subject).toBe("1 issue came back in web");
  });

  it("sends one mail when two runs overlap", async () => {
    await ingest(project.key, [item()]);
    await Promise.all([run(), run()]);

    expect(mails).toHaveLength(1);
  });

  it("waits, without claiming the interval, when the write budget has no room", async () => {
    await ingest(project.key, [item()]);
    await run(NOON, { DAILY_WRITE_BUDGET: "5" });
    expect(mails).toHaveLength(0);
    await run();
    expect(mails).toHaveLength(1);
  });

  it("sends the part of a backlog that fits the write budget", async () => {
    await seed(50);
    await run(NOON, { DAILY_WRITE_BUDGET: "30" });

    expect(mails[0]!.subject).toBe("14 new issues in web");
    expect(mails[0]!.text).toContain("m50\n");
    expect(await marked()).toBe(36);
    expect(await systemRows()).toBeLessThanOrEqual(30);
  });

  it.each([{ ALERT_EMAIL: "" }, { EMAIL: undefined }, { ALERT_FROM: "" }])("does nothing without %o", async (overrides) => {
    await ingest(project.key, [item()]);

    expect(await run(NOON, overrides)).toEqual({ sent: 0, rowsWritten: 0 });
    expect(await marked()).toBe(1);
  });
});

describe("the cron", () => {
  async function cron(at: number, envValue: Env) {
    setNow(at);
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController({ scheduledTime: at, cron: "*/5 * * * *" }), envValue, ctx);
    await waitOnExecutionContext(ctx);
  }

  const THREE_AM = Date.UTC(2026, 11, 21, 3);

  it("cleans up at minute 0 only, and still does when the mail fails", async () => {
    await ingest(project.key, [item()]);
    await env.DB.prepare("UPDATE issues SET last_seen = 0, alert = NULL").run();
    await ingest(project.key, [item({ fp: "aaaaaaaa" })]);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    send = async () => {
      throw Object.assign(new Error("owner@example.test is not verified"), { code: "E_RECIPIENT" });
    };
    const values = { ...env, ...mailEnv() };

    await cron(THREE_AM + 5 * MINUTE, values);
    expect(await issueRow(project.id, FP)).not.toBeNull();
    expect(log.mock.calls).toEqual([["alert mail failed", "Error", "E_RECIPIENT"]]);

    await env.DB.prepare("UPDATE cleanup_state SET last_alert_at = 0").run();
    send = () => Promise.reject(undefined);
    await cron(THREE_AM, values);
    expect(await issueRow(project.id, FP)).toBeNull();
    expect(log).toHaveBeenLastCalledWith("alert mail failed", undefined, undefined);

    // Not a mail error, so the whole error is logged.
    await env.DB.prepare("UPDATE issues SET last_seen = 0").run();
    await cron(THREE_AM + 24 * 60 * MINUTE, { ...values, DB: failingDb("issues_alert") });
    expect(log).toHaveBeenLastCalledWith("alerts failed", expect.objectContaining({ message: "no database" }));
    expect(await issueRow(project.id, "aaaaaaaa")).toBeNull();
    log.mockRestore();
  });

  it("sends the alerts when the cleanup fails", async () => {
    await ingest(project.key, [item()]);
    const values = { ...env, ...mailEnv(), DB: failingDb("DELETE FROM") };

    await expect(cron(THREE_AM, values)).rejects.toThrow("no database");
    expect(mails).toHaveLength(1);
    expect(await row()).toMatchObject({ alert: null });
  });

  it("stays under 50 D1 queries with a backlog and a full mail", async () => {
    const gone = await createProject("gone");
    const fill = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1500)
      INSERT INTO issues (project_id, fingerprint, level, message, count, first_seen, last_seen, alert)
      SELECT ?1, printf('%016x', i), 'error', 'm', 1, ?2, ?2, hex(randomblob(16)) FROM n`;
    await env.DB.prepare(fill).bind(project.id, NOON - 100 * 86_400_000).run();
    await env.DB.prepare(fill).bind(gone.id, NOON).run();
    await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(gone.id).run();
    const counted = countingEnv({ ...mailEnv(), CLEANUP_MAX_ROWS: "100000", DAILY_WRITE_BUDGET: "1000000" });
    await cron(THREE_AM, counted);

    expect(mails).toHaveLength(1);
    expect(counted.queries()).toBeLessThan(50);
  });
});

describe("mail text", () => {
  const steady = { grown_at: null, grown_to: null, grown_from: null, ignore_ended_at: null, visits: null, visits_since: null, environments: "[]" };
  const links = (html: string) => [...html.matchAll(/<a href="([^"]*)"[^>]*>(.*?)<\/a>/g)].map(([, url, text]) => `${text} ${url}`);

  it("cannot hold links, extra lines or hidden characters", () => {
    const hostile = [
      "see https://evil.test/a?b=1 or www.evil.test",
      "mail a@evil.test or tel:+628123456789",
      "例子.中国 例子。中国 evil．test evil｡test",
      "one\r\nBcc: x@evil.test\u2028two\u2029three\u0085four",
      "\u202Egnp.exe\u200B \u2066x\u2069\u0000",
    ];
    const issue = {
      id: 7, alert: "x", project_name: "web", level: "error", count: 1, first_seen: NOON, regressed_at: null, traffic: 2, ...steady,
    };
    const { subject, text } = compose(hostile.map((message) => ({ ...issue, type: message, message, last_release: message })));
    const captured = text.replaceAll("https://errors.risanb.com/#/issue/7", "").replaceAll("]: ", "] ");

    expect(subject).toBe("5 new issues in web");
    expect(text.split("\n")).toHaveLength(5 * 4);
    expect(captured).not.toMatch(/[^\s[][@.。．｡][^\s\]]/u);
    expect(captured).not.toMatch(/(?:https?|tel|Bcc):\S/);
    expect(text).not.toMatch(/[^\P{C}\n]|[\u2028\u2029]/u);
  });

  it("shows captured text in the HTML part as text only", () => {
    const hostile = '</div><img src=x onerror="y"><a href=\'https://evil.test\'>pay</a> &lt; \uFF1Cscript\uFF1E a@evil.test';
    const issue = {
      id: 7, alert: "x", project_name: "<b>web</b>", level: "error", count: 1, first_seen: NOON, regressed_at: null, traffic: 2, ...steady,
    };
    const { html } = compose([{ ...issue, type: hostile, message: hostile, last_release: hostile }]);

    expect(html).not.toMatch(/<(?:img|script|b)\b/);
    expect(links(html)).toEqual(["View issue https://errors.risanb.com/#/issue/7"]);
    expect(html).toContain("&lt;b&gt;web&lt;/b&gt;");
    expect(html.replaceAll("\u200B", "").split("&lt;img src=x onerror=&quot;y&quot;&gt;")).toHaveLength(1 + 5);
    // An invisible space keeps mail clients from linking these.
    expect(html.replaceAll("https://errors.risanb.com/#/issue/7", "")).not.toMatch(/https:\/\/|evil\.test|a@evil/);
  });

  // The visible text of each issue, without the invisible spaces.
  const rows = (html: string) =>
    html.replaceAll("\u200B", "").split('border-top:1px solid #e4e4e8;word-break:break-word">').slice(1)
      .map((part) => part.replace(/<[^>]*(?:>|$)/g, "").replaceAll("&middot;", "|").trim());

  it("breaks up phone numbers in the HTML part", () => {
    const numbers = ["+1 (415) 555-0123", "tel:+628123456789", "0812.3456.789", "4155550123"];
    const issue = {
      id: 7, alert: "x", project_name: "web", level: "error", count: 1, first_seen: NOON, regressed_at: null, traffic: 2, ...steady,
    };
    const { html } = compose(numbers.map((number) => ({ ...issue, type: number, message: number, last_release: number })));

    rows(html).forEach((row, index) => expect(row.split(numbers[index]!)).toHaveLength(1 + 3));
    expect(html.replace(/<[^>]*>/g, "|")).not.toMatch(/\d(?:[ ()+./-]*\d){6,}/);
  });

  it("names an issue without a message or with an odd project name", () => {
    const issue = {
      id: 7, alert: "x", project_name: "web\r\napp", level: "error", type: null, message: " ", count: 1, first_seen: NOON,
      last_release: "\u200B ", regressed_at: null, traffic: 2, ...steady,
    };
    const { subject, text, html } = compose([issue]);

    expect(subject).toBe("1 new issue in web app");
    expect(text).toContain("NEW  (no message)\n  web app | error | 1 event | first seen ");
    expect(text).not.toContain("release");
    expect(rows(html)[0]).toMatch(/^New \(no message\)\n1 event \| first seen [^|]+ \| View issue$/);
  });

  it("names the projects, the state and the time of each issue", () => {
    const issue = {
      id: 7, alert: "x", project_name: "web", level: "warning", type: null, message: "slow", count: 1482, first_seen: Date.UTC(2026, 11, 22, 16, 52),
      last_release: null, regressed_at: null, traffic: 1, ...steady,
    };
    const returned = {
      ...issue, id: 8, project_name: "api", level: "error", type: "TypeError", message: "x is <undefined>", count: 3, last_release: "4f2a91c",
      regressed_at: Date.UTC(2026, 11, 22, 17, 5), traffic: 2,
    };
    const { subject, text, html } = compose([issue, returned]);

    expect(subject).toBe("1 new issue, 1 came back in 2 projects");
    expect(text).toContain("NEW  slow\n  web | warning | 1,482 events | first seen 22 Dec, 23:52 | likely bot");
    expect(text).toContain("CAME BACK  TypeError: x is <undefined>\n  api | error | 3 events | came back 23 Dec, 00:05 | release 4f2a91c");

    expect(rows(html)).toEqual([
      "New slow\nweb | warning | 1,482 events | first seen 22 Dec, 23:52 | likely bot | View issue",
      "Came back TypeError: x is &lt;undefined&gt;\napi | 3 events | came back 23 Dec, 00:05 | release 4f2a91c | View issue",
    ]);
    expect(links(html)).toEqual([7, 8].map((id) => `View issue https://errors.risanb.com/#/issue/${id}`));
  });

  it("names a growing issue, by the latest reason for its alert", () => {
    const grown = {
      id: 7, alert: "x", project_name: "web", level: "error", type: "TypeError", message: "x", count: 9000, first_seen: NOON - 9 * DAY_MS,
      last_release: null, regressed_at: NOON - 5 * DAY_MS, traffic: 2, ...steady, grown_at: NOON, grown_to: 5012, grown_from: 40,
    };
    const { subject, text, html } = compose([grown]);

    expect(subject).toBe("1 growing issue in web");
    expect(text).toContain("GROWING  TypeError: x\n  web | error | 5,012 events in one day, up from 40 | growing since 20 Dec, 19:00\n");
    expect(rows(html)).toEqual(["Growing TypeError: x\n5,012 events in one day, up from 40 | growing since 20 Dec, 19:00 | View issue"]);
    expect(compose([{ ...grown, grown_from: null }]).text).toContain("up from 0 |");

    const others = [{ ...grown, ...steady, regressed_at: null }, { ...grown, regressed_at: NOON + 1 }, { ...grown, regressed_at: null }];
    expect(compose(others).subject).toBe("1 new issue, 1 came back, 1 growing in web");
    expect(compose([grown, grown]).subject).toBe("2 growing issues in web");
  });

  it("names an issue that is no longer ignored", () => {
    const issue = {
      id: 7, alert: "x", project_name: "web", level: "error", type: "TypeError", message: "x", count: 140, first_seen: NOON - 9 * DAY_MS,
      last_release: null, regressed_at: NOON - 5 * DAY_MS, traffic: 2, ...steady, ignore_ended_at: NOON,
    };
    const { subject, text, html } = compose([issue]);

    expect(subject).toBe("1 issue no longer ignored in web");
    expect(text).toContain("IGNORE ENDED  TypeError: x\n  web | error | 140 events | ignored until 20 Dec, 19:00\n");
    expect(rows(html)).toEqual(["Ignore ended TypeError: x\n140 events | ignored until 20 Dec, 19:00 | View issue"]);

    const later = [issue, { ...issue, regressed_at: NOON + 1 }, { ...issue, grown_at: NOON + 1 }];
    expect(compose(later).subject).toBe("1 issue came back, 1 no longer ignored, 1 growing in web");
  });

  it("names every environment, also after a long or hostile one", () => {
    const issue = {
      id: 7, alert: "x", project_name: "web", level: "error", type: null, message: "x", count: 1, first_seen: NOON, last_release: null,
      regressed_at: null, traffic: 2, ...steady, environments: JSON.stringify(["a".repeat(200), "<b>evil.test", "production"]),
    };
    const { text, html } = compose([issue]);

    expect(text).toContain(`| in ${"a".repeat(30)}, <b>evil[.]test, production\n`);
    expect(html).toContain("&lt;b&gt;evil");
    expect(html).not.toContain("evil.test");
    expect(html).toContain(", production &middot;");
  });

  it("keeps ordinary messages readable and cuts long ones", () => {
    expect(plain("Cannot read properties of undefined (reading 'x')", 200)).toBe("Cannot read properties of undefined (reading 'x')");
    expect(plain("a.b failed: no.", 200)).toBe("a[.]b failed: no.");
    expect(plain("😀".repeat(300), 200)).toBe("😀".repeat(200));
  });
});
