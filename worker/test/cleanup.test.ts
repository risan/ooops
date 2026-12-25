import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { deleteIssues } from "../src/cleanup";
import worker from "../src/index";
import { DAY_MS, NOON, adminRequest, call, countingEnv, createProject, ingest, item, login, resetAll, tableCounts } from "./helpers";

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

async function setBacklog(value: number) {
  await env.DB.prepare("UPDATE cleanup_state SET backlog = ? WHERE id = 1").bind(value).run();
}

async function backlog(): Promise<number> {
  const row = await env.DB.prepare("SELECT backlog FROM cleanup_state WHERE id = 1").first<{ backlog: number }>();

  return row!.backlog;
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

    // 10 rows a run: 8 daily rows, the backlog flag and the usage record.
    await runCron({ ...env, CLEANUP_MAX_ROWS: "10" });

    expect(await count("SELECT COUNT(*) AS n FROM issue_daily")).toBe(32);

    await runCron({ ...env, CLEANUP_MAX_ROWS: "10" });
    expect(await count("SELECT COUNT(*) AS n FROM issue_daily")).toBe(24);
    expect(await count("SELECT rows_written AS n FROM usage_daily WHERE project_id = 0")).toBeLessThanOrEqual(20);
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
    await setBacklog(1);

    await runCron(env, NOON);

    expect(await count("SELECT COUNT(*) AS n FROM issues WHERE id = ?", old)).toBe(1);
    expect(await count("SELECT issue_count AS n FROM projects")).toBe(99);
    expect(await count("SELECT COUNT(*) AS n FROM issue_daily")).toBe(0);
  });

  it("sweeps issues of deleted projects every hour", async () => {
    const project = await createProject("web");
    await addIssue(project.id, "a".repeat(16), NOON, [TODAY], 1);
    await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(project.id).run();
    await setBacklog(1);

    await runCron(env, NOON);

    expect(await tableCounts()).toMatchObject({ issues: 0, samples: 0, issue_daily: 0 });
    expect(await backlog()).toBe(2);
  });

  it("makes exactly one D1 query in an hourly run with no backlog", async () => {
    const project = await createProject("web");
    await addIssue(project.id, "a".repeat(16), NOON, [TODAY - 40]);
    const counted = countingEnv();

    await runCron(counted, NOON);

    expect(counted.queries()).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM issue_daily")).toBe(1);
  });

  it("sets the backlog when a 03:00 run runs out of room and clears it when one finishes", async () => {
    const project = await createProject("web");
    const days = Array.from({ length: 40 }, (_, index) => TODAY - 31 - index);
    await addIssue(project.id, "a".repeat(16), NOON, days);

    await runCron({ ...env, CLEANUP_MAX_ROWS: "10" });
    expect(await backlog()).toBe(1);

    // The hourly runs continue while there is a backlog.
    await runCron(env, NOON);
    expect(await count("SELECT COUNT(*) AS n FROM issue_daily")).toBe(0);
    expect(await backlog()).toBe(2);
  });

  it("continues a project delete that ran out of room in the next hourly run", async () => {
    const cookie = await login();
    const project = await createProject("web");

    for (let n = 0; n < 5; n += 1) {
      await addIssue(project.id, n.toString(16).padStart(16, "0"), NOON, [TODAY, TODAY - 1], 2);
    }

    await env.DB.prepare("INSERT INTO usage_daily (day, project_id, rows_written) VALUES (?, 999, 990)").bind(TODAY).run();
    const response = await call(adminRequest("DELETE", `/api/admin/projects/${project.id}`, { cookie }), { ...env, DAILY_WRITE_BUDGET: "1000" });
    expect(await response.json()).toEqual({ done: false, retry_after: 12 * 3600 });
    expect(await backlog()).toBe(1);

    // The next day's budget is fresh.
    await env.DB.prepare("DELETE FROM usage_daily").run();
    await runCron(env, NOON + 3600_000);

    expect(await tableCounts()).toMatchObject({ projects: 0, issues: 0, samples: 0, issue_daily: 0 });
    expect(await backlog()).toBe(2);
  });

  it("stays under 50 D1 queries per run with a large backlog", async () => {
    const kept = await createProject("web");
    const gone = await createProject("gone");
    const seed = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1500)
      INSERT INTO issues (project_id, fingerprint, level, message, count, first_seen, last_seen)
      SELECT ?, printf('%016x', i), 'error', 'm', 1, ?, ? FROM n`;
    await env.DB.prepare(seed).bind(kept.id, NOON - 100 * DAY_MS, NOON - 100 * DAY_MS).run();
    await env.DB.prepare(seed).bind(gone.id, NOON, NOON).run();
    await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(gone.id).run();
    const counted = countingEnv({ CLEANUP_MAX_ROWS: "100000", DAILY_WRITE_BUDGET: "1000000" });

    await runCron(counted);

    expect(counted.queries()).toBeLessThan(50);
    expect(await backlog()).toBe(1);
  });

  it("lowers each project's issue_count as it deletes issues", async () => {
    const web = await createProject("web");
    const api = await createProject("api");
    await addIssue(web.id, "a".repeat(16), NOON - 100 * DAY_MS, [], 3);
    await addIssue(web.id, "b".repeat(16), NOON - 100 * DAY_MS);
    await addIssue(web.id, "c".repeat(16), NOON);
    await addIssue(api.id, "d".repeat(16), NOON - 100 * DAY_MS);

    const result = await deleteIssues(env.DB, "i.last_seen < ?1", NOON - 90 * DAY_MS, 100);

    expect(result.finished).toBe(true);
    expect(await count("SELECT issue_count AS n FROM projects WHERE id = ?", web.id)).toBe(1);
    expect(await count("SELECT issue_count AS n FROM projects WHERE id = ?", api.id)).toBe(0);
  });

  it("counts the issue_count updates in the room", async () => {
    const web = await createProject("web");
    await addIssue(web.id, "a".repeat(16), NOON - 100 * DAY_MS, [], 3);
    await addIssue(web.id, "b".repeat(16), NOON - 100 * DAY_MS, [], 3);
    await env.DB.prepare("UPDATE issues SET alert = hex(randomblob(16))").run();
    const counted = countingEnv();
    const tooSmall = await deleteIssues(counted.DB, "i.last_seen < ?1", NOON - 90 * DAY_MS, 6);
    expect(tooSmall).toEqual({ written: 0, finished: false, outOfRoom: true });

    const result = await deleteIssues(counted.DB, "i.last_seen < ?1", NOON - 90 * DAY_MS, 7);

    expect(result).toMatchObject({ finished: false, outOfRoom: true });
    expect(counted.rowsWritten()).toBeLessThanOrEqual(7);
    expect(await count("SELECT COUNT(*) AS n FROM issues")).toBe(1);
    expect(await count("SELECT issue_count AS n FROM projects WHERE id = ?", web.id)).toBe(1);
  });

  it.each(["daily rows", "issues"])("keeps an old issue that comes back just before the %s are deleted", async (moment) => {
    const web = await createProject("web");
    await addIssue(web.id, "a".repeat(16), NOON - 100 * DAY_MS, [], 1);
    await addIssue(web.id, "b".repeat(16), NOON - 100 * DAY_MS, [], 1);
    let events = 0;

    async function comeBack() {
      events += 1;
      await ingest(web.key, [item({ fp: "a".repeat(16) })]);
    }

    const db = {
      prepare(sql: string) {
        const statement = env.DB.prepare(sql);

        if (moment === "issues" || !sql.startsWith("DELETE FROM issue_daily")) {
          return statement;
        }

        return {
          bind: (...values: unknown[]) => ({
            async run() {
              await comeBack();

              return statement.bind(...values).run();
            },
          }),
        };
      },
      async batch(statements: D1PreparedStatement[]) {
        if (moment === "issues") {
          await comeBack();
        }

        return env.DB.batch(statements);
      },
    } as unknown as D1Database;

    expect(await deleteIssues(db, "i.last_seen < ?1", NOON - 90 * DAY_MS, 100)).toMatchObject({ finished: true });
    expect(events).toBe(1);

    const { results } = await env.DB.prepare("SELECT fingerprint, count FROM issues").all();
    expect(results).toEqual([{ fingerprint: "a".repeat(16), count: 2 }]);
    expect(await count("SELECT COUNT(*) AS n FROM samples")).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM issue_daily")).toBe(1);
    expect(await count("SELECT issue_count AS n FROM projects WHERE id = ?", web.id)).toBe(1);
  });

  it("leaves an issue that got a daily row meanwhile for the next round, within the room", async () => {
    const web = await createProject("web");
    const id = await addIssue(web.id, "a".repeat(16), NOON - 100 * DAY_MS);
    let batches = 0;
    const db = {
      prepare: (sql: string) => env.DB.prepare(sql),
      async batch(statements: D1PreparedStatement[]) {
        batches += 1;

        if (batches === 1) {
          await env.DB.prepare("INSERT INTO issue_daily (issue_id, day, count) VALUES (?, ?, 1)").bind(id, TODAY).run();
        }

        return env.DB.batch(statements);
      },
    } as unknown as D1Database;

    expect(await deleteIssues(db, "i.last_seen < ?1", NOON - 90 * DAY_MS, 100)).toMatchObject({ finished: true });
    expect(batches).toBe(2);
    expect(await count("SELECT COUNT(*) AS n FROM issues")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM issue_daily")).toBe(0);
  });

  it("scans issues once when nothing matches", async () => {
    const project = await createProject("web");
    await addIssue(project.id, "a".repeat(16), NOON, [TODAY], 1);
    const counted = countingEnv();

    const result = await deleteIssues(counted.DB, "i.last_seen < ?1", NOON - 90 * DAY_MS, 100);

    expect(result).toEqual({ written: 0, finished: true, outOfRoom: false });
    expect(counted.queries()).toBe(1);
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

  it("keeps the backlog when a project delete stops during a 03:00 daily pass", async () => {
    const cookie = await login();
    const project = await createProject("web");

    for (let n = 0; n < 5; n += 1) {
      await addIssue(project.id, n.toString(16).padStart(16, "0"), NOON, [TODAY, TODAY - 1], 2);
    }

    await env.DB.prepare("INSERT INTO usage_daily (day, project_id, rows_written) VALUES (?, 999, 990)").bind(TODAY).run();

    let triggered = false;
    const racingEnv = interceptDb(env, (sql) => sql.includes("DELETE FROM issue_daily") && sql.includes("JOIN issue_daily"), async () => {
      if (triggered) {
        return;
      }

      triggered = true;
      const response = await call(adminRequest("DELETE", `/api/admin/projects/${project.id}`, { cookie }), { ...env, DAILY_WRITE_BUDGET: "1000" });
      expect(await response.json()).toEqual({ done: false, retry_after: 12 * 3600 });
    });

    await runCron(racingEnv, THREE_AM);

    expect(triggered).toBe(true);
    expect(await backlog()).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM issues")).toBeGreaterThan(0);

    await env.DB.prepare("DELETE FROM usage_daily").run();
    await runCron(env, NOON);

    expect(await tableCounts()).toMatchObject({ projects: 0, issues: 0, samples: 0, issue_daily: 0 });
    expect(await backlog()).toBe(2);
  });

  it("keeps the backlog when a project delete stops during an hourly backlog pass", async () => {
    const cookie = await login();
    const first = await createProject("first");
    const second = await createProject("second");
    await addIssue(first.id, "a".repeat(16), NOON, [TODAY], 1);
    await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(first.id).run();
    await setBacklog(1);

    for (let n = 0; n < 5; n += 1) {
      await addIssue(second.id, n.toString(16).padStart(16, "0"), NOON, [TODAY, TODAY - 1], 2);
    }

    await env.DB.prepare("INSERT INTO usage_daily (day, project_id, rows_written) VALUES (?, 999, 990)").bind(TODAY).run();

    let triggered = false;
    const racingEnv = interceptDb(env, (sql) => sql.includes("DELETE FROM issue_daily") && sql.includes("JOIN issue_daily"), async () => {
      if (triggered) {
        return;
      }

      triggered = true;
      const response = await call(adminRequest("DELETE", `/api/admin/projects/${second.id}`, { cookie }), { ...env, DAILY_WRITE_BUDGET: "1000" });
      expect(await response.json()).toEqual({ done: false, retry_after: 12 * 3600 });
    });

    await runCron(racingEnv, NOON);

    expect(triggered).toBe(true);
    expect(await backlog()).toBe(3);
    expect(await count("SELECT COUNT(*) AS n FROM issues WHERE project_id = ?", first.id)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM issues WHERE project_id = ?", second.id)).toBeGreaterThan(0);

    await env.DB.prepare("DELETE FROM usage_daily").run();
    await runCron(env, NOON + 3600_000);

    expect(await tableCounts()).toMatchObject({ projects: 0, issues: 0, samples: 0, issue_daily: 0 });
    expect(await backlog()).toBe(4);
  });

  it("keeps the backlog when overlapping cleanup runs cross a project delete", async () => {
    const cookie = await login();
    const first = await createProject("first");
    const second = await createProject("second");
    await addIssue(first.id, "a".repeat(16), NOON, [TODAY], 1);
    await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(first.id).run();
    await setBacklog(1);

    for (let n = 0; n < 5; n += 1) {
      await addIssue(second.id, n.toString(16).padStart(16, "0"), NOON, [TODAY, TODAY - 1], 2);
    }

    await env.DB.prepare("INSERT INTO usage_daily (day, project_id, rows_written) VALUES (?, 999, 990)").bind(TODAY).run();

    let triggered = false;
    const racingEnv = interceptDb(env, (sql) => sql.includes("DELETE FROM issue_daily") && sql.includes("JOIN issue_daily"), async () => {
      if (triggered) {
        return;
      }

      triggered = true;
      await runCron(env, NOON);
      expect(await backlog()).toBe(2);

      const response = await call(adminRequest("DELETE", `/api/admin/projects/${second.id}`, { cookie }), { ...env, DAILY_WRITE_BUDGET: "1000" });
      expect(await response.json()).toEqual({ done: false, retry_after: 12 * 3600 });
      expect(await backlog()).toBe(3);
    });

    await runCron(racingEnv, NOON);

    expect(triggered).toBe(true);
    expect(await backlog()).toBe(3);
    expect(await count("SELECT COUNT(*) AS n FROM issues WHERE project_id = ?", first.id)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM issues WHERE project_id = ?", second.id)).toBeGreaterThan(0);

    await env.DB.prepare("DELETE FROM usage_daily").run();
    await runCron(env, NOON + 3600_000);

    expect(await tableCounts()).toMatchObject({ projects: 0, issues: 0, samples: 0, issue_daily: 0 });
    expect(await backlog()).toBe(4);
  });

  it("writes zero rows for the backlog update when an already-odd backlog stays incomplete", async () => {
    const project = await createProject("web");
    const days = Array.from({ length: 40 }, (_, index) => TODAY - 31 - index);
    await addIssue(project.id, "a".repeat(16), NOON, days);
    await setBacklog(3);
    const backlogUpdates: D1Result[] = [];
    const realDb = env.DB;
    const realSymbol = Symbol("real");

    function wrap(sql: string, statement: D1PreparedStatement): D1PreparedStatement {
      return {
        [realSymbol]: statement,
        bind: (...values: unknown[]) => wrap(sql, statement.bind(...values)),
        first: (column?: string) => (column === undefined ? statement.first() : statement.first(column)),
        run: async () => {
          const result = await statement.run();

          if (sql.includes("UPDATE cleanup_state")) {
            backlogUpdates.push(result);
          }

          return result;
        },
        all: () => statement.all(),
        raw: () => statement.raw(),
      } as unknown as D1PreparedStatement;
    }

    const wrappedEnv: Env = {
      ...env,
      CLEANUP_MAX_ROWS: "10",
      DB: {
        prepare: (sql: string) => wrap(sql, realDb.prepare(sql)),
        batch: (statements: D1PreparedStatement[]) =>
          realDb.batch(statements.map((statement) => (statement as unknown as { [realSymbol]: D1PreparedStatement })[realSymbol])),
        exec: (sql: string) => realDb.exec(sql),
      } as unknown as D1Database,
    };

    await runCron(wrappedEnv, NOON);

    expect(await backlog()).toBe(3);
    expect(backlogUpdates).toHaveLength(1);
    expect(backlogUpdates[0]!.meta.changes).toBe(0);
    expect(backlogUpdates[0]!.meta.rows_written ?? 0).toBe(0);
  });
});

describe("source map cleanup", () => {
  const MIB = 1024 * 1024;

  // `files` maps, the first at `createdAt` and each next one a second later.
  async function addRelease(projectId: number, release: string, createdAt: number, files = 1, bytes = 100) {
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i + 1 < ?1)
       INSERT INTO source_maps (project_id, release, asset, created_at, bytes, payload)
       SELECT ?2, ?3, '/' || i || '.js', ?4 + i * 1000, ?5, '{}' FROM n`,
    )
      .bind(files, projectId, release, createdAt, bytes)
      .run();
  }

  async function releases(projectId: number): Promise<string[]> {
    const { results } = await env.DB.prepare("SELECT DISTINCT release FROM source_maps WHERE project_id = ? ORDER BY release")
      .bind(projectId)
      .all<{ release: string }>();

    return results.map((row) => row.release);
  }

  function names(from: number, to: number): string[] {
    return Array.from({ length: to - from + 1 }, (_, index) => `r${String(from + index).padStart(2, "0")}`);
  }

  it("keeps the newest 3 releases of a site with no deploys for 90 days", async () => {
    const quiet = await createProject("quiet");
    const busy = await createProject("busy");

    for (const [index, release] of names(1, 23).entries()) {
      await addRelease(quiet.id, release, NOON - (200 - index) * DAY_MS, 2);
      await addRelease(busy.id, release, NOON - (24 - index) * 3600_000);
    }

    // A map that arrives late does not make its release newer, and neither
    // does an event that names it.
    await env.DB.prepare("INSERT INTO source_maps VALUES (?, 'r01', '/late.js', ?, 100, '{}')").bind(quiet.id, NOON).run();
    await ingest(quiet.key, [item()], env, { release: "r02" });
    await ingest(quiet.key, [item({ fp: "b".repeat(16) })], env, { release: "zz" });
    const counted = countingEnv();
    await runCron(counted);

    expect(await releases(quiet.id)).toEqual(names(21, 23));
    expect(await releases(busy.id)).toEqual(names(21, 23));
    expect(await count("SELECT COUNT(*) AS n FROM source_maps WHERE project_id = ?", quiet.id)).toBe(6);
    expect(counted.sqls.filter((sql) => sql.includes("payload"))).toEqual([]);
    expect(await backlog()).toBe(0);
  });

  it("breaks ties between releases of the same moment by name", async () => {
    const web = await createProject("web");

    for (const release of names(1, 22).reverse()) {
      await addRelease(web.id, release, NOON - DAY_MS);
    }

    await runCron();

    expect(await releases(web.id)).toEqual(names(20, 22));
  });

  it("deletes the oldest releases of all projects over 24 MiB, but never a project's newest", async () => {
    const quiet = await createProject("quiet");
    const web = await createProject("web");
    const api = await createProject("api");
    await addRelease(quiet.id, "only", NOON - 300 * DAY_MS, 1, 4 * MIB);
    await addRelease(web.id, "r01", NOON - 9 * DAY_MS, 2, 2 * MIB);
    await addRelease(api.id, "r02", NOON - 8 * DAY_MS, 2, 2 * MIB);
    await addRelease(web.id, "r03", NOON - 7 * DAY_MS, 2, 2 * MIB);
    await addRelease(api.id, "r04", NOON - 6 * DAY_MS, 2, 2 * MIB);
    await addRelease(web.id, "r05", NOON - 5 * DAY_MS, 2, 2 * MIB);
    await addRelease(api.id, "r06", NOON - 4 * DAY_MS, 2, 2 * MIB);
    await addRelease(api.id, "r07", NOON - 3 * DAY_MS, 2, 2 * MIB);

    await runCron();

    // r02 is the fourth release of its project. Without r01, exactly 24 MiB stay.
    expect(await releases(quiet.id)).toEqual(["only"]);
    expect(await releases(web.id)).toEqual(["r03", "r05"]);
    expect(await releases(api.id)).toEqual(["r04", "r06", "r07"]);
    expect(await backlog()).toBe(0);
  });

  it("deletes the oldest releases over 1,100 files and counts only maps that would stay", async () => {
    const quiet = await createProject("quiet");
    const web = await createProject("web");
    const gone = await createProject("gone");
    await addRelease(quiet.id, "only", NOON - 300 * DAY_MS, 300);
    await addRelease(web.id, "r01", NOON - 3 * DAY_MS, 100);
    await addRelease(web.id, "r02", NOON - 2 * DAY_MS, 400);
    await addRelease(web.id, "r03", NOON - DAY_MS, 400);
    await addRelease(gone.id, "gone", NOON, 300);
    await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(gone.id).run();

    await runCron();

    // 1,100 without the deleted project's maps.
    expect(await count("SELECT COUNT(*) AS n FROM source_maps")).toBe(1100);
    expect(await releases(gone.id)).toEqual([]);

    // One more file is over the limit, and a release goes as a whole.
    await addRelease(web.id, "r04", NOON, 1);
    await runCron();

    expect(await releases(web.id)).toEqual(["r03", "r04"]);
    expect(await releases(quiet.id)).toEqual(["only"]);
  });

  it("keeps the newest releases even when they alone are over the target", async () => {
    const web = await createProject("web");
    const api = await createProject("api");
    await addRelease(web.id, "r01", NOON - 2 * DAY_MS, 1, 15 * MIB);
    await addRelease(api.id, "r01", NOON - DAY_MS, 1, 15 * MIB);

    await runCron();

    expect(await count("SELECT COUNT(*) AS n FROM source_maps")).toBe(2);
    expect(await backlog()).toBe(0);
  });

  it("stays in its room and goes on in the hourly runs without changing the ranks", async () => {
    const web = await createProject("web");

    for (const [index, release] of names(1, 5).entries()) {
      await addRelease(web.id, release, NOON - (30 - index) * 3600_000, release === "r01" ? 9 : 1);
    }

    // The other maps of r01 arrived last: without its first map it would rank newest.
    await env.DB.prepare("UPDATE source_maps SET created_at = ? WHERE release = 'r01' AND asset != '/0.js'").bind(NOON).run();
    const counted = countingEnv({ CLEANUP_MAX_ROWS: "10" });
    await runCron(counted);

    expect(counted.rowsWritten()).toBeLessThanOrEqual(10);
    expect(await backlog()).toBe(1);
    expect(await releases(web.id)).toContain("r01");

    await runCron({ ...env, CLEANUP_MAX_ROWS: "10" }, NOON);

    expect(await releases(web.id)).toEqual(names(3, 5));
    expect(await backlog()).toBe(2);
  });
});

function interceptDb(base: Env, match: (sql: string) => boolean, beforeRun: () => Promise<void>): Env {
  const realDb = base.DB;
  const realSymbol = Symbol("real");

  function wrap(sql: string, statement: D1PreparedStatement): D1PreparedStatement {
    return {
      [realSymbol]: statement,
      bind: (...values: unknown[]) => wrap(sql, statement.bind(...values)),
      first: (column?: string) => (column === undefined ? statement.first() : statement.first(column)),
      run: async () => {
        if (match(sql)) {
          await beforeRun();
        }

        return statement.run();
      },
      all: () => statement.all(),
      raw: () => statement.raw(),
    } as unknown as D1PreparedStatement;
  }

  return {
    ...base,
    DB: {
      prepare: (sql: string) => wrap(sql, realDb.prepare(sql)),
      batch: (statements: D1PreparedStatement[]) =>
        realDb.batch(statements.map((statement) => (statement as unknown as { [realSymbol]: D1PreparedStatement })[realSymbol])),
      exec: (sql: string) => realDb.exec(sql),
    } as unknown as D1Database,
  };
}
