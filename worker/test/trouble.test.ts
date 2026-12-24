import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { runTrouble } from "../src/trouble";
import { DAY_MS, NOON, countingEnv, createProject, ingest, item, resetAll, setNow } from "./helpers";

const MINUTE = 60_000;
const TODAY = Math.floor(NOON / DAY_MS);
type Mail = { from: { name: string; email: string }; to: string; subject: string; text: string; html: string };

let mails: Mail[];
let send: (mail: Mail) => Promise<void>;

beforeEach(async () => {
  await resetAll();
  mails = [];
  send = async () => {};
});

// A fake binding: no test can reach a real mailbox.
function mailEnv(overrides: Partial<Env> = {}): Env {
  const EMAIL = {
    async send(mail: Mail) {
      await send(mail);
      mails.push(mail);
    },
  } as unknown as SendEmail;

  return { ...env, EMAIL, ALERT_EMAIL: "owner@example.test", ALERT_FROM: "alerts@example.test", DAILY_WRITE_BUDGET: "1000", ...overrides };
}

function run(at = NOON, overrides: Partial<Env> = {}) {
  setNow(at);

  return runTrouble(mailEnv(overrides), at);
}

async function usage(rows: number, projectId = 0, fields: { items?: number; dropped?: number; new_issues?: number } = {}, day = TODAY) {
  await env.DB.prepare("INSERT OR REPLACE INTO usage_daily (day, project_id, rows_written, items, dropped, new_issues) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(day, projectId, rows, fields.items ?? 0, fields.dropped ?? 0, fields.new_issues ?? 0)
    .run();
}

const subjects = () => mails.map(({ subject }) => subject);

describe("the write budget", () => {
  it("sends nothing below 80%, and writes nothing", async () => {
    await usage(799);
    const counted = countingEnv();
    expect(await run(NOON, { DB: counted.DB })).toEqual([]);
    expect(mails).toEqual([]);
    expect(counted.queries()).toBe(1);
    expect(counted.rowsWritten()).toBe(0);
  });

  it("sends one mail at 80% and one at 100%, each once a day", async () => {
    await usage(800);
    expect(await run()).toEqual([`${TODAY}:budget-80`]);
    expect(await run(NOON + 5 * MINUTE)).toEqual([]);
    await usage(1000);
    expect(await run(NOON + 10 * MINUTE)).toEqual([`${TODAY}:budget-100`]);
    expect(await run(NOON + 15 * MINUTE)).toEqual([]);
    expect(subjects()).toEqual(["Ooops! has used 80% of today's write budget", "Ooops! records no errors: today's write budget is used up"]);
    expect(mails[1]).toMatchObject({ from: { name: "Ooops!", email: "alerts@example.test" }, to: "owner@example.test" });
    expect(mails[1]!.text).toBe(
      "Ooops! records no errors: today's write budget is used up\n  It wrote all 1,000 rows of its budget for one day. It starts again 21 Dec, 07:00.\n  https://errors.risanb.com/#/usage\n",
    );

    await usage(900, 0, {}, TODAY + 1);
    expect(await run(NOON + DAY_MS)).toEqual([`${TODAY + 1}:budget-80`]);
  });

  // The number of the second day has "100" in it.
  it.each([TODAY, 21_001])("does not send 80%% after 100%% on day %i", async (day) => {
    const noon = day * DAY_MS + DAY_MS / 2;
    await usage(1000, 0, {}, day);
    expect(await run(noon)).toEqual([`${day}:budget-100`]);
    await usage(900, 0, {}, day);
    expect(await run(noon + 5 * MINUTE)).toEqual([]);
  });

  it("counts its own writes", async () => {
    await usage(800);
    const counted = countingEnv();
    await run(NOON, { DB: counted.DB });
    expect(counted.rowsWritten()).toBe(3);
    expect((await env.DB.prepare("SELECT rows_written FROM usage_daily WHERE project_id = 0").first<number>("rows_written"))! - 800).toBe(counted.rowsWritten());
  });
});

describe("storage and projects", () => {
  it("names a full storage", async () => {
    expect(await run(NOON, { STORAGE_SOFT_BYTES: "1" })).toEqual([`${TODAY}:storage`]);
    expect(mails[0]!.text).toContain("Known issues are still counted, without details.");
  });

  it("names a project near its daily items, counting dropped ones", async () => {
    const web = await createProject("web", { daily_item_cap: 100 });
    await usage(1, web.id, { items: 89 });
    expect(await run()).toEqual([]);
    await usage(1, web.id, { items: 80, dropped: 10 });
    expect(await run(NOON + 5 * MINUTE)).toEqual([`${TODAY}:items-${web.id}`, `${TODAY}:dropped-${web.id}`]);
    expect(subjects()).toEqual(["web has used 90% of its daily items (and 1 more problem)"]);
  });

  it("names the limit that dropped new errors", async () => {
    const web = await createProject("web", { daily_new_issue_cap: 1 });
    const api = await createProject("api", { max_issues: 1 });
    const batch = [item({ fp: "aaaaaaaa" }), item({ fp: "bbbbbbbb" }), item({ fp: "cccccccc" })];
    await ingest(web.key, batch);
    await ingest(api.key, batch);

    expect(await run()).toEqual([`${TODAY}:dropped-${api.id}`, `${TODAY}:dropped-${web.id}`]);
    expect(mails[0]!.subject).toBe("api lost 2 new errors (and 1 more problem)");
    expect(mails[0]!.text).toContain("api lost 2 new errors\n  It holds its limit of 1 stored issue.");
    expect(mails[0]!.text).toContain("web lost 2 new errors\n  It reached its limit of 1 new issue for one day.");
  });

  it("names lost errors once, also when the limit has room again", async () => {
    const web = await createProject("web", { max_issues: 1 });
    await ingest(web.key, [item({ fp: "aaaaaaaa" }), item({ fp: "bbbbbbbb" })]);
    await env.DB.prepare("UPDATE projects SET max_issues = 100").run();
    expect(await run()).toEqual([`${TODAY}:dropped-${web.id}`]);
    expect(mails[0]!.text).toContain("a limit was reached that has room again");
    await env.DB.prepare("UPDATE projects SET daily_new_issue_cap = 1").run();
    expect(await run(NOON + 5 * MINUTE)).toEqual([]);
  });

  it("says nothing when a limit is reached and nothing was dropped", async () => {
    const web = await createProject("web", { max_issues: 1 });
    await ingest(web.key, [item()]);
    expect(await run()).toEqual([]);
  });

  it("shows a project name as text", async () => {
    const odd = await createProject('<img src=x>\nevil.test "a"', { daily_item_cap: 1 });
    await usage(1, odd.id, { items: 1 });
    await run();
    expect(mails[0]!.html).not.toContain("<img");
    expect(mails[0]!.html).not.toContain("evil.test");
    expect(mails[0]!.subject).not.toContain("\n");
    expect(mails[0]!.text).toContain("evil[.]test");
  });
});

describe("around midnight", () => {
  const MIDNIGHT = (TODAY + 1) * DAY_MS;

  it("reports what was lost after the last run of the day, but no early warnings", async () => {
    const web = await createProject("web", { daily_item_cap: 100 });
    const api = await createProject("api", { daily_item_cap: 100 });
    await usage(1000, web.id, { items: 95, dropped: 2 });
    await usage(1, api.id, { items: 95 });
    expect(await run(MIDNIGHT)).toEqual([`${TODAY}:budget-100`, `${TODAY}:dropped-${web.id}`]);
    expect(mails[0]!.text).toContain("Ooops! recorded no errors for a while: its write budget was used up\n  It wrote all 1,000 rows of its budget for one day. It started again 21 Dec, 07:00.");
    expect(await run(MIDNIGHT + 5 * MINUTE)).toEqual([]);
  });

  it("does not repeat a problem of the day before, and starts the new day", async () => {
    await usage(1000);
    expect(await run(MIDNIGHT - 5 * MINUTE)).toEqual([`${TODAY}:budget-100`]);
    await usage(1000, 0, {}, TODAY + 1);
    expect(await run(MIDNIGHT)).toEqual([`${TODAY + 1}:budget-100`]);
    expect(await run(MIDNIGHT + 5 * MINUTE)).toEqual([]);
  });

  it("tries a mail again that failed before midnight", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await usage(1000);
    send = async () => {
      throw new Error("no mail");
    };
    expect(await run(MIDNIGHT - 5 * MINUTE)).toEqual([]);
    send = async () => {};
    expect(await run(MIDNIGHT + 25 * MINUTE)).toEqual([`${TODAY}:budget-100`]);
    log.mockRestore();
  });

  it("leaves the day before alone after an hour", async () => {
    await usage(1000);
    expect(await run(MIDNIGHT + 60 * MINUTE)).toEqual([]);
  });
});

describe("sending", () => {
  it("does nothing without a recipient", async () => {
    await usage(1000);
    const counted = countingEnv();
    expect(await run(NOON, { DB: counted.DB, ALERT_EMAIL: undefined })).toEqual([]);
    expect(counted.queries()).toBe(0);
  });

  it("sends one mail when runs overlap", async () => {
    await usage(1000);
    const sent = await Promise.all([run(), run(), run()]);
    expect(sent.flat()).toEqual([`${TODAY}:budget-100`]);
    expect(mails).toHaveLength(1);
  });

  it("tries a failed mail again after 30 minutes, without the address in the log", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await usage(1000);
    send = async () => {
      throw new Error("owner@example.test is not allowed");
    };
    expect(await run()).toEqual([]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("owner@");
    send = async () => {};
    expect(await run(NOON + 25 * MINUTE)).toEqual([]);
    expect(await run(NOON + 30 * MINUTE)).toEqual([`${TODAY}:budget-100`]);
    log.mockRestore();
  });

  it("runs from the cron when the budget is used up, also after a failed alert run", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await usage(1000);
    const DB = {
      prepare(sql: string) {
        if (sql.includes("issues_alert")) {
          throw new Error("no database");
        }

        return env.DB.prepare(sql);
      },
      batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
    } as unknown as D1Database;
    const context = createExecutionContext();
    await worker.scheduled(createScheduledController({ scheduledTime: NOON + 5 * MINUTE, cron: "*/5 * * * *" }), mailEnv({ DB }), context);
    await waitOnExecutionContext(context);
    expect(mails).toHaveLength(1);
    log.mockRestore();
  });
});

describe("when Cloudflare refuses every query", () => {
  const refuse = () => {
    throw new Error("D1_ERROR: Your account has exceeded D1's free tier daily row write limit");
  };
  const DB = { prepare: () => ({ bind: () => ({}) }), batch: refuse } as unknown as D1Database;

  it("sends at most 3 mails a day, the last one just before the limit starts again", async () => {
    const midnight = NOON - 12 * 60 * MINUTE;
    const times: string[] = [];

    for (let at = midnight; at < midnight + DAY_MS; at += 5 * MINUTE) {
      if ((await run(at, { DB })).length > 0) {
        times.push(new Date(at).toISOString().slice(11, 16));
      }
    }

    expect(times).toEqual(["07:55", "15:55", "23:55"]);
    expect(mails[0]!.subject).toBe("Ooops! records no errors: Cloudflare refuses its database");
    expect(mails[0]!.text).toContain("It starts again 21 Dec, 07:00.");
  });

  it("does not hide another error", async () => {
    const broken = { ...DB, batch: () => Promise.reject(new Error("no database")) } as unknown as D1Database;
    await expect(run(NOON, { DB: broken })).rejects.toThrow("no database");
  });
});
