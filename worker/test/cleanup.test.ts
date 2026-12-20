import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { DAY_MS, NOON, countingEnv, createProject, resetAll, tableCounts } from "./helpers";

const TODAY = Math.floor(NOON / DAY_MS);

beforeEach(async () => {
  await resetAll();
});

const THREE_AM = Date.UTC(2026, 11, 20, 3, 0, 0);

async function runCron(envValue: Env = env, scheduledTime = THREE_AM) {
  const controller = createScheduledController({ scheduledTime, cron: "0 * * * *" });
  const ctx = createExecutionContext();
  await worker.scheduled(controller, envValue, ctx);
  await waitOnExecutionContext(ctx);
}

async function addIssue(projectId: number, fingerprint: string, lastSeen: number, dailyDays: number[] = [], samples = 0): Promise<number> {
  const row = await env.DB.prepare(
    `INSERT INTO issues (project_id, fingerprint, level, message, count, first_seen, last_seen)
     VALUES (?, ?, 'error', 'm', 1, ?, ?) RETURNING id`,
  )
    .bind(projectId, fingerprint, lastSeen, lastSeen)
    .first<{ id: number }>();
  const id = row!.id;
  // As ingest would, so the cron's issue_count recompute has nothing to fix.
  await env.DB.prepare("UPDATE projects SET issue_count = issue_count + 1 WHERE id = ?").bind(projectId).run();

  for (const day of dailyDays) {
    await env.DB.prepare("INSERT INTO issue_daily (issue_id, day, count) VALUES (?, ?, 1)").bind(id, day).run();
  }

  for (let slot = 0; slot < samples; slot += 1) {
    await env.DB.prepare("INSERT INTO samples (issue_id, slot, ts, data) VALUES (?, ?, ?, '{}')").bind(id, slot, lastSeen).run();
  }

  return id;
}

async function count(sql: string, ...values: unknown[]): Promise<number> {
  const row = await env.DB.prepare(sql).bind(...values).first<{ n: number }>();

  return row!.n;
}

describe("cleanup cron", () => {
  it("deletes issues not seen for 90 days with their rows, keeps recent ones", async () => {
    const project = await createProject("web");
    const old = await addIssue(project.id, "a".repeat(16), NOON - 91 * DAY_MS, [TODAY - 91], 3);
    const recent = await addIssue(project.id, "b".repeat(16), NOON - 89 * DAY_MS, [TODAY - 1], 2);

    await runCron();

    expect(await count("SELECT COUNT(*) AS n FROM issues WHERE id = ?", old)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM samples WHERE issue_id = ?", old)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM issue_daily WHERE issue_id = ?", old)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM issues WHERE id = ?", recent)).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM samples WHERE issue_id = ?", recent)).toBe(2);
    expect(await count("SELECT COUNT(*) AS n FROM issue_daily WHERE issue_id = ?", recent)).toBe(1);
  });

  it("deletes daily rows outside the 30-day window", async () => {
    const project = await createProject("web");
    const id = await addIssue(project.id, "a".repeat(16), NOON, [TODAY, TODAY - 29, TODAY - 30, TODAY - 45]);

    await runCron();

    const { results } = await env.DB.prepare("SELECT day FROM issue_daily WHERE issue_id = ? ORDER BY day DESC").bind(id).all();
    expect(results).toEqual([{ day: TODAY }, { day: TODAY - 29 }]);
  });

  it("sweeps issues left behind by a deleted project", async () => {
    const project = await createProject("web");
    const kept = await createProject("api");
    await addIssue(project.id, "a".repeat(16), NOON, [TODAY], 1);
    await addIssue(kept.id, "b".repeat(16), NOON, [TODAY], 1);
    await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(project.id).run();

    await runCron();

    expect(await tableCounts()).toMatchObject({ issues: 1, samples: 1, issue_daily: 1 });
  });

  it("deletes old usage rows and keeps recent ones", async () => {
    await env.DB.prepare("INSERT INTO usage_daily (day, project_id, rows_written) VALUES (?, 1, 5), (?, 1, 5), (?, 1, 5)")
      .bind(TODAY - 31, TODAY - 29, TODAY)
      .run();

    await runCron();

    const { results } = await env.DB.prepare("SELECT day FROM usage_daily WHERE project_id = 1 ORDER BY day").all();
    expect(results).toEqual([{ day: TODAY - 29 }, { day: TODAY }]);
  });

  it("stops at CLEANUP_MAX_ROWS", async () => {
    const project = await createProject("web");
    const days = Array.from({ length: 40 }, (_, index) => TODAY - 31 - index);
    await addIssue(project.id, "a".repeat(16), NOON, days);

    // 10 rows a run: 9 daily rows and the run's own usage record.
    await runCron({ ...env, CLEANUP_MAX_ROWS: "10" });

    expect(await count("SELECT COUNT(*) AS n FROM issue_daily")).toBe(31);

    await runCron({ ...env, CLEANUP_MAX_ROWS: "10" });
    expect(await count("SELECT COUNT(*) AS n FROM issue_daily")).toBe(22);
    expect(await count("SELECT rows_written AS n FROM usage_daily WHERE project_id = 0")).toBe(20);
  });

  it("keeps issue deletes within CLEANUP_MAX_ROWS", async () => {
    const project = await createProject("web");

    for (let n = 0; n < 20; n += 1) {
      await addIssue(project.id, n.toString(16).padStart(16, "0"), NOON - 100 * DAY_MS);
    }

    await runCron({ ...env, CLEANUP_MAX_ROWS: "10" });

    const deleted = 20 - (await count("SELECT COUNT(*) AS n FROM issues"));
    expect(deleted).toBeGreaterThan(0);
    expect(deleted).toBeLessThanOrEqual(10);
    // The cleanup's own record: what D1 reported, plus one for the upsert.
    expect(await count("SELECT rows_written AS n FROM usage_daily WHERE project_id = 0")).toBeLessThanOrEqual(11);
  });

  it("recomputes each project's issue_count", async () => {
    const project = await createProject("web");
    await addIssue(project.id, "a".repeat(16), NOON);
    await addIssue(project.id, "b".repeat(16), NOON - 91 * DAY_MS);
    await env.DB.prepare("UPDATE projects SET issue_count = 99").run();

    await runCron();

    expect(await count("SELECT issue_count AS n FROM projects WHERE id = ?", project.id)).toBe(1);
  });

  it("records its writes under project 0", async () => {
    const project = await createProject("web");
    await addIssue(project.id, "a".repeat(16), NOON - 91 * DAY_MS, [], 2);

    await runCron();

    expect(await count("SELECT rows_written AS n FROM usage_daily WHERE day = ? AND project_id = 0", TODAY)).toBeGreaterThanOrEqual(4);
  });

  it("stays within the write budget", async () => {
    const project = await createProject("web");
    const days = Array.from({ length: 40 }, (_, index) => TODAY - 31 - index);
    await addIssue(project.id, "a".repeat(16), NOON, days);
    await env.DB.prepare("INSERT INTO usage_daily (day, project_id, rows_written) VALUES (?, 999, 880)").bind(TODAY).run();

    await runCron({ ...env, DAILY_WRITE_BUDGET: "1000" });

    // 10% of the budget stays in reserve for ingest.
    expect(await count("SELECT SUM(rows_written) AS n FROM usage_daily WHERE day = ?", TODAY)).toBeLessThanOrEqual(900);
    expect(await count("SELECT COUNT(*) AS n FROM issue_daily")).toBeLessThan(40);
  });

  it("skips when only the reserve is left", async () => {
    const project = await createProject("web");
    await addIssue(project.id, "a".repeat(16), NOON, [TODAY - 40]);
    await env.DB.prepare("INSERT INTO usage_daily (day, project_id, rows_written) VALUES (?, 999, 900)").bind(TODAY).run();

    await runCron({ ...env, DAILY_WRITE_BUDGET: "1000" });

    expect(await count("SELECT COUNT(*) AS n FROM issue_daily")).toBe(1);
  });

  it("runs issue retention and the issue_count recompute only at 03:00 UTC", async () => {
    const project = await createProject("web");
    const old = await addIssue(project.id, "a".repeat(16), NOON - 91 * DAY_MS);
    await addIssue(project.id, "b".repeat(16), NOON, [TODAY - 40]);
    await env.DB.prepare("UPDATE projects SET issue_count = 99").run();

    await runCron(env, NOON);

    expect(await count("SELECT COUNT(*) AS n FROM issues WHERE id = ?", old)).toBe(1);
    expect(await count("SELECT issue_count AS n FROM projects")).toBe(99);
    expect(await count("SELECT COUNT(*) AS n FROM issue_daily")).toBe(0);
  });

  it("sweeps issues of deleted projects every hour", async () => {
    const project = await createProject("web");
    await addIssue(project.id, "a".repeat(16), NOON, [TODAY], 1);
    await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(project.id).run();

    await runCron(env, NOON);

    expect(await tableCounts()).toMatchObject({ issues: 0, samples: 0, issue_daily: 0 });
  });

  it("keeps old-issue deletes within the row limit when issues have samples", async () => {
    const project = await createProject("web");

    for (let n = 0; n < 10; n += 1) {
      await addIssue(project.id, n.toString(16).padStart(16, "0"), NOON - 100 * DAY_MS, [TODAY - 95], 3);
    }

    const counted = countingEnv({ CLEANUP_MAX_ROWS: "20" });
    await runCron(counted);

    expect(counted.rowsWritten()).toBeLessThanOrEqual(20);
    expect(await count("SELECT COUNT(*) AS n FROM issues")).toBeLessThan(10);
  });

  it("skips when the write budget is used up", async () => {
    const project = await createProject("web");
    await addIssue(project.id, "a".repeat(16), NOON - 91 * DAY_MS);
    await env.DB.prepare("INSERT INTO usage_daily (day, project_id, rows_written) VALUES (?, 1, 100)").bind(TODAY).run();

    await runCron({ ...env, DAILY_WRITE_BUDGET: "100" });

    expect(await count("SELECT COUNT(*) AS n FROM issues")).toBe(1);
  });
});
