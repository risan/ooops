import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { estimateWrites, isDailyLimitError } from "../src/budget";
import {
  DAY_MS,
  NOON,
  countingEnv,
  createProject,
  ingest,
  issueRow,
  item,
  resetAll,
  setNow,
  tableCounts,
} from "./helpers";

const HOUR_MS = 3_600_000;
const TODAY = Math.floor(NOON / DAY_MS);
const SECONDS_TO_MIDNIGHT = 12 * 3600;

beforeEach(async () => {
  await resetAll();
});

async function snapshot() {
  const usage = await env.DB.prepare("SELECT * FROM usage_daily ORDER BY day, project_id").all();
  const issues = await env.DB.prepare("SELECT * FROM issues ORDER BY id").all();

  return { counts: await tableCounts(), usage: usage.results, issues: issues.results };
}

async function seedUsage(projectId: number, rowsWritten: number, items = 0) {
  await env.DB.prepare("INSERT INTO usage_daily (day, project_id, rows_written, items) VALUES (?, ?, ?, ?)")
    .bind(TODAY, projectId, rowsWritten, items)
    .run();
}

async function expectRetryAfter(response: Response, seconds: number) {
  expect(response.status).toBe(429);
  expect(response.headers.get("Retry-After")).toBe(String(seconds));
  expect(response.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After");
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  expect(await response.json()).toEqual({ error: expect.any(String), retry_after: seconds });
}

function fp(n: number): string {
  return n.toString(16).padStart(16, "0");
}

describe("project daily item cap", () => {
  it("rejects a batch that would cross the cap, whole, writing nothing", async () => {
    const project = await createProject("web", { daily_item_cap: 3 });
    expect((await ingest(project.key, [item({ fp: fp(1) }), item({ fp: fp(2) })])).status).toBe(202);
    const before = await snapshot();

    const response = await ingest(project.key, [item({ fp: fp(1) }), item({ fp: fp(3) })]);

    await expectRetryAfter(response, SECONDS_TO_MIDNIGHT);
    expect(await snapshot()).toEqual(before);
  });

  it("counts distinct fingerprints, not the sum of count", async () => {
    const project = await createProject("web", { daily_item_cap: 2 });

    const response = await ingest(project.key, [item({ count: 500 }), item({ count: 500 }), item({ fp: fp(9), count: 9 })]);

    expect(response.status).toBe(202);
  });

  it("answers later requests that day from memory", async () => {
    const project = await createProject("web", { daily_item_cap: 1 });
    await ingest(project.key, [item({ fp: fp(1) })]);
    await ingest(project.key, [item({ fp: fp(2) })]);

    const counted = countingEnv();
    const response = await ingest(project.key, [item({ fp: fp(3) })], counted);

    await expectRetryAfter(response, SECONDS_TO_MIDNIGHT);
    expect(counted.queries()).toBe(0);
  });

  it("drops the over-cap flag when a cache refresh shows a new cap", async () => {
    const project = await createProject("web", { daily_item_cap: 1 });
    await ingest(project.key, [item({ fp: fp(1) })]);
    expect((await ingest(project.key, [item({ fp: fp(2) })])).status).toBe(429);
    // Changed by another isolate: this one only learns it from the database.
    await env.DB.prepare("UPDATE projects SET daily_item_cap = 10 WHERE id = ?").bind(project.id).run();

    setNow(NOON + 30_000);
    expect((await ingest(project.key, [item({ fp: fp(2) })])).status).toBe(429);

    setNow(NOON + 61_000);
    expect((await ingest(project.key, [item({ fp: fp(2) })])).status).toBe(202);
  });

  it("does not block other projects", async () => {
    const web = await createProject("web", { daily_item_cap: 1 });
    const api = await createProject("api");
    await ingest(web.key, [item({ fp: fp(1) })]);
    await ingest(web.key, [item({ fp: fp(2) })]);

    expect((await ingest(api.key, [item()])).status).toBe(202);
  });

  it("opens again the next UTC day", async () => {
    const project = await createProject("web", { daily_item_cap: 1 });
    await ingest(project.key, [item({ fp: fp(1) })]);
    expect((await ingest(project.key, [item({ fp: fp(2) })])).status).toBe(429);

    setNow(NOON + DAY_MS);

    expect((await ingest(project.key, [item({ fp: fp(2) })])).status).toBe(202);
  });
});

describe("account write budget", () => {
  it("switches to counts-only at 80%: issue rows, no samples, no daily rows", async () => {
    const project = await createProject("web");
    await seedUsage(0, 80);
    const budgetEnv = { ...env, DAILY_WRITE_BUDGET: "100" };

    const response = await ingest(project.key, [item({ sample: { n: 1 } })], budgetEnv);

    expect(response.status).toBe(202);
    const issue = await issueRow(project.id, "0123456789abcdef");
    expect(issue!.count).toBe(1);
    expect(issue!.sample_seq).toBe(0);
    const counts = await tableCounts();
    expect(counts.samples).toBe(0);
    expect(counts.issue_daily).toBe(0);
  });

  it("rejects at 100% with nothing written, then answers from memory", async () => {
    const project = await createProject("web");
    await seedUsage(0, 100);
    const before = await snapshot();
    const budgetEnv = { ...env, DAILY_WRITE_BUDGET: "100" };

    await expectRetryAfter(await ingest(project.key, [item()], budgetEnv), SECONDS_TO_MIDNIGHT);
    expect(await snapshot()).toEqual(before);

    const counted = countingEnv({ DAILY_WRITE_BUDGET: "100" });
    await expectRetryAfter(await ingest(project.key, [item()], counted), SECONDS_TO_MIDNIGHT);
    expect(counted.queries()).toBe(0);
  });

  it("sums rows written across projects", async () => {
    const web = await createProject("web");
    const api = await createProject("api");
    await seedUsage(web.id, 60);
    await seedUsage(api.id, 40);

    const response = await ingest(web.key, [item()], { ...env, DAILY_WRITE_BUDGET: "100" });

    expect(response.status).toBe(429);
  });

  it("maps D1 daily limit errors to 429 until midnight", async () => {
    const project = await createProject("web");
    const failing = {
      prepare: (sql: string) => env.DB.prepare(sql),
      batch: async () => {
        throw new Error(
          "D1_ERROR: Your account has exceeded D1's free tier daily row write limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue.",
        );
      },
    } as unknown as D1Database;

    await expectRetryAfter(await ingest(project.key, [item()], { ...env, DB: failing }), SECONDS_TO_MIDNIGHT);

    const counted = countingEnv();
    await expectRetryAfter(await ingest(project.key, [item()], counted), SECONDS_TO_MIDNIGHT);
    expect(counted.queries()).toBe(0);
  });
});

describe("new issue caps", () => {
  it("drops items past the daily new issue cap and counts them", async () => {
    const project = await createProject("web", { daily_new_issue_cap: 2 });
    await ingest(project.key, [item({ fp: fp(1) })]);

    const response = await ingest(project.key, [item({ fp: fp(1) }), item({ fp: fp(2) }), item({ fp: fp(3) })]);

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: 2, dropped: 1 });
    expect((await tableCounts()).issues).toBe(2);
    expect((await issueRow(project.id, fp(1)))!.count).toBe(2);
    const usage = await env.DB.prepare("SELECT items, dropped FROM usage_daily WHERE project_id = ?").bind(project.id).first();
    expect(usage).toEqual({ items: 3, dropped: 1 });
  });

  it("counts dropped items toward the daily item cap", async () => {
    const project = await createProject("web", { daily_item_cap: 3, daily_new_issue_cap: 1 });

    await ingest(project.key, [item({ fp: fp(1) })]);
    await ingest(project.key, [item({ fp: fp(2) }), item({ fp: fp(3) })]);
    const response = await ingest(project.key, [item({ fp: fp(1) })]);

    expect(response.status).toBe(429);
  });

  it("reads no COUNT scan when a batch creates issues", async () => {
    const project = await createProject("web");
    const counted = countingEnv();

    const response = await ingest(project.key, [item({ fp: fp(1) }), item({ fp: fp(2) })], counted);

    expect(response.status).toBe(202);
    expect(counted.batches).toHaveLength(2);
    expect(counted.sqls.filter((sql) => /COUNT\(/i.test(sql))).toEqual([]);
  });

  it("counts a new issue toward today's cap whatever its first_ts", async () => {
    const project = await createProject("web", { daily_new_issue_cap: 1 });

    await ingest(project.key, [item({ fp: fp(1), first_ts: NOON - 23 * HOUR_MS, last_ts: NOON - 23 * HOUR_MS })]);
    const response = await ingest(project.key, [item({ fp: fp(2) })]);

    expect(await response.json()).toEqual({ accepted: 0, dropped: 1 });
  });

  it("keeps projects.issue_count and usage new_issues up to date", async () => {
    const project = await createProject("web");

    await ingest(project.key, [item({ fp: fp(1) }), item({ fp: fp(2) })]);
    await ingest(project.key, [item({ fp: fp(1) }), item({ fp: fp(3) })]);

    const row = await env.DB.prepare("SELECT issue_count FROM projects WHERE id = ?").bind(project.id).first();
    expect(row).toEqual({ issue_count: 3 });
    const usage = await env.DB.prepare("SELECT new_issues FROM usage_daily WHERE project_id = ?").bind(project.id).first();
    expect(usage).toEqual({ new_issues: 3 });
  });

  it("counts issues from earlier days toward max_issues but not the daily cap", async () => {
    const project = await createProject("web", { daily_new_issue_cap: 2, max_issues: 3 });
    await ingest(project.key, [item({ fp: fp(1) }), item({ fp: fp(2) })]);
    setNow(NOON + DAY_MS);

    const response = await ingest(project.key, [item({ fp: fp(3) }), item({ fp: fp(4) }), item({ fp: fp(1) })]);

    expect(await response.json()).toEqual({ accepted: 2, dropped: 1 });
    expect((await tableCounts()).issues).toBe(3);
  });

  it("answers a batch past the new-issue cap with one read and one write batch", async () => {
    const project = await createProject("web", { daily_new_issue_cap: 1 });
    await ingest(project.key, [item({ fp: fp(1) })]);
    await ingest(project.key, [item({ fp: fp(2) })]);

    const counted = countingEnv();
    const response = await ingest(project.key, [item({ fp: fp(3) })], counted);

    expect(await response.json()).toEqual({ accepted: 0, dropped: 1 });
    // One read batch and one write batch (the dropped count).
    expect(counted.queries()).toBe(2);
  });
});

describe("storage guard", () => {
  it("goes counts-only and creates no issues above the soft size", async () => {
    const project = await createProject("web");
    const smallEnv = { ...env, STORAGE_SOFT_BYTES: "1" };
    await ingest(project.key, [item({ fp: fp(1) })], smallEnv);
    // A resolved issue would normally take a sample when it comes back.
    await env.DB.prepare("UPDATE issues SET status = 'resolved'").run();
    const before = await tableCounts();

    setNow(NOON + 5 * 60_000);
    const response = await ingest(project.key, [item({ fp: fp(1), sample: { n: 1 } }), item({ fp: fp(2) })], env);

    expect(await response.json()).toEqual({ accepted: 1, dropped: 1 });
    expect((await issueRow(project.id, fp(1)))!.count).toBe(2);
    const after = await tableCounts();
    expect(after.issues).toBe(before.issues);
    expect(after.samples).toBe(before.samples);
    const daily = await env.DB.prepare("SELECT SUM(count) AS n FROM issue_daily").first<{ n: number }>();
    expect(daily!.n).toBe(1);
  });

  it("looks at the size again after 10 minutes", async () => {
    const project = await createProject("web");
    await ingest(project.key, [item({ fp: fp(1) })], { ...env, STORAGE_SOFT_BYTES: "1" });

    setNow(NOON + 10 * 60_000 + 1);
    const response = await ingest(project.key, [item({ fp: fp(2) })]);

    expect(await response.json()).toEqual({ accepted: 1 });
  });
});

describe("key lookups", () => {
  it("makes no D1 query for a malformed key", async () => {
    const counted = countingEnv();

    expect((await ingest("not-a-key", [item()], counted)).status).toBe(401);
    expect(counted.queries()).toBe(0);
  });

  it("caches an unknown key for 60 seconds", async () => {
    const counted = countingEnv();
    const key = "e".repeat(32);

    expect((await ingest(key, [item()], counted)).status).toBe(401);
    expect((await ingest(key, [item()], counted)).status).toBe(401);
    expect(counted.queries()).toBe(1);

    setNow(NOON + 60_001);
    await ingest(key, [item()], counted);
    expect(counted.queries()).toBe(2);
  });
});

describe("D1 limit errors", () => {
  it("matches D1's messages whatever the case", () => {
    expect(
      isDailyLimitError(
        new Error(
          "Your account has exceeded D1's free tier daily row read limit. Upgrade to a paid plan or wait until tomorrow (midnight UTC) to continue. See https://developers.cloudflare.com/d1/platform/limits/ for more details.",
        ),
      ),
    ).toBe(true);
    expect(isDailyLimitError(new Error("D1_ERROR: Your account has exceeded D1's free tier daily row write limit."))).toBe(true);
    expect(isDailyLimitError(new Error("Account EXCEEDED its Daily Row Write Limit"))).toBe(true);
    expect(isDailyLimitError("Exceeded D1 Daily Row limit")).toBe(true);
    expect(isDailyLimitError(new Error("D1 DB is overloaded"))).toBe(false);
    expect(isDailyLimitError(new Error("Exceeded maximum DB size."))).toBe(false);
  });
});

describe("write estimate", () => {
  it("adds up statement costs", () => {
    expect(estimateWrites({ newIssues: 0, existingIssues: 0, samples: 0, dailyRows: 0, alerts: 0 })).toBe(1);
    expect(estimateWrites({ newIssues: 2, existingIssues: 3, samples: 1, dailyRows: 5, alerts: 0 })).toBe(15);
    expect(estimateWrites({ newIssues: 0, existingIssues: 3, samples: 1, dailyRows: 5, alerts: 0 })).toBe(10);
  });

  async function recorded(projectId: number): Promise<number> {
    const row = await env.DB.prepare("SELECT COALESCE(SUM(rows_written), 0) AS n FROM usage_daily WHERE project_id = ?")
      .bind(projectId)
      .first<{ n: number }>();

    return row!.n;
  }

  // Each case sends one batch and checks the estimate added to usage_daily
  // is at least what D1 reports it wrote.
  async function check(projectKey: string, projectId: number, items: ReturnType<typeof item>[], envOverrides: Partial<Env> = {}) {
    const counted = countingEnv(envOverrides);
    const before = await recorded(projectId);

    expect((await ingest(projectKey, items, counted)).status).toBe(202);

    const estimate = (await recorded(projectId)) - before;
    const writeBatch = counted.batches.at(-1)!;
    const actual = writeBatch.reduce((sum, result) => sum + result.meta.rows_written, 0);
    expect(estimate).toBeGreaterThanOrEqual(actual);

    return { estimate, actual };
  }

  it("is never below D1's rows_written", async () => {
    const project = await createProject("web");

    // new issue + new sample + new daily row + new usage row
    await check(project.key, project.id, [item({ fp: fp(1), sample: { n: 1 } })]);
    // existing issue + existing daily row + existing usage row, no sample
    await check(project.key, project.id, [item({ fp: fp(1) })]);
    // existing issue with a new sample in slot 1
    setNow(NOON + HOUR_MS);
    await check(project.key, project.id, [item({ fp: fp(1), sample: { n: 2 } })]);
    // sample overwrite: slot 0 again after slots 1 and 2
    setNow(NOON + 2 * HOUR_MS);
    await check(project.key, project.id, [item({ fp: fp(1), sample: { n: 3 } })]);
    setNow(NOON + 3 * HOUR_MS);
    await check(project.key, project.id, [item({ fp: fp(1), sample: { n: 4 } })]);
    // new daily row on the next day, for a new and an existing issue
    setNow(NOON + DAY_MS);
    await check(project.key, project.id, [item({ fp: fp(1) }), item({ fp: fp(2), sample: { n: 5 } })]);
    // a full batch of new issues
    await check(
      project.key,
      project.id,
      Array.from({ length: 50 }, (_, index) => item({ fp: fp(100 + index), sample: { n: index } })),
    );
  });

  it.each([
    ["normally", {}],
    ["in counts-only mode", { DAILY_WRITE_BUDGET: "100" }],
  ])("is never below D1's rows_written for alert marks %s", async (_name, overrides: Partial<Env>) => {
    const project = await createProject("web");

    if (overrides.DAILY_WRITE_BUDGET) {
      await seedUsage(0, 80);
    }

    const batch = [item({ fp: fp(1) }), item({ fp: fp(2) }), item({ fp: fp(3), level: "info" })];
    await check(project.key, project.id, batch, overrides);
    // Repeats on issues that still wait for their mail.
    await check(project.key, project.id, batch, overrides);
    await env.DB.prepare("UPDATE issues SET alert = NULL, status = 'resolved', resolved_at = ?").bind(NOON - 1).run();
    // Returns, which mark again.
    await check(project.key, project.id, batch, overrides);
  });

  it("is never below D1's rows_written in counts-only mode", async () => {
    const project = await createProject("web");
    await seedUsage(0, 80);

    await check(project.key, project.id, [item({ fp: fp(1), sample: { n: 1 } })], { DAILY_WRITE_BUDGET: "100" });
    await check(project.key, project.id, [item({ fp: fp(1) }), item({ fp: fp(2) })], { DAILY_WRITE_BUDGET: "100" });
  });
});
