import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { DAY_MS, NOON, adminRequest, call, countingEnv, createProject, ingest, item, login, resetAll } from "./helpers";

const TODAY = Math.floor(NOON / DAY_MS);
let cookie: string;

beforeEach(async () => {
  await resetAll();
  cookie = await login();
});

async function analytics(query = "", envValue: Env = env) {
  const response = await call(adminRequest("GET", `/api/admin/analytics${query}`, { cookie }), envValue);

  return { status: response.status, body: await response.json() as any };
}

async function daily(issueId: number, day: number, count: number) {
  await env.DB.prepare("INSERT OR REPLACE INTO issue_daily (issue_id, day, count) VALUES (?, ?, ?)").bind(issueId, day, count).run();
}

describe("analytics", () => {
  it("requires authentication and validates bounded filters", async () => {
    const response = await call(adminRequest("GET", "/api/admin/analytics"));
    expect(response.status).toBe(401);

    for (const query of ["?days=1", "?days=365", "?days=7.0", "?project_id=", "?project_id=0", "?project_id=-1", "?project_id=1%20OR%201"]) {
      expect((await analytics(query)).status, query).toBe(400);
    }
  });

  it("returns zero-filled UTC days and meaningful zero totals without projects", async () => {
    const { status, body } = await analytics("?days=7");
    expect(status).toBe(200);
    expect(body.totals).toEqual({ events: 0, active_issues: 0, open_issues: 0, new_issues: 0 });
    expect(body.daily).toEqual(Array.from({ length: 7 }, (_, index) => ({ day: TODAY - 6 + index, count: 0 })));
    expect(body.levels).toEqual({ error: 0, warning: 0, info: 0 });
    expect(body.top_issues).toEqual([]);
    expect((await analytics()).body.daily).toHaveLength(30);
  });

  it("uses retained counts, window boundaries and current issue state rather than lifetime counts", async () => {
    const web = await createProject("web");
    const api = await createProject("api");
    await ingest(web.key, [item({ count: 100 }), item({ fp: "1111111111111111", level: "warning", count: 20 })]);
    await ingest(api.key, [item({ level: "info", count: 80 })]);
    const issues = await env.DB.prepare("SELECT id, project_id, level FROM issues ORDER BY id").all<{ id: number; project_id: number; level: string }>();
    const error = issues.results.find((row) => row.project_id === web.id && row.level === "error")!.id;
    const warning = issues.results.find((row) => row.level === "warning")!.id;
    const info = issues.results.find((row) => row.level === "info")!.id;
    await env.DB.prepare("DELETE FROM issue_daily").run();
    await daily(error, TODAY - 30, 1000);
    await daily(error, TODAY - 29, 11);
    await daily(error, TODAY - 7, 7);
    await daily(error, TODAY - 6, 3);
    await daily(error, TODAY, 5);
    await daily(error, TODAY + 1, 1000);
    await daily(warning, TODAY, 2);
    await daily(info, TODAY, 4);
    await env.DB.prepare("UPDATE issues SET status = 'resolved', first_seen = ? WHERE id = ?").bind((TODAY - 50) * DAY_MS, error).run();
    const week = (await analytics("?days=7")).body;
    expect(week.totals).toEqual({ events: 14, active_issues: 3, open_issues: 2, new_issues: 2 });
    expect(week.levels).toEqual({ error: 8, warning: 2, info: 4 });
    expect(week.daily[0]).toEqual({ day: TODAY - 6, count: 3 });
    expect(week.daily[6]).toEqual({ day: TODAY, count: 11 });
    expect(week.top_issues.map((row: any) => row.id)).toEqual([error, info, warning]);
    expect(week.top_issues[0]).toMatchObject({ project_name: "web", events: 8, status: "resolved" });
    const month = (await analytics()).body;
    expect(month.totals.events).toBe(32);
    const filtered = (await analytics(`?days=7&project_id=${web.id}`)).body;
    expect(filtered.totals.events).toBe(10);
    expect(filtered.top_issues.every((row: any) => row.project_id === web.id)).toBe(true);
    expect((await analytics("?project_id=999")).body.totals.events).toBe(0);
    // A pending project cleanup must not leak orphaned issue history.
    await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(api.id).run();
    expect((await analytics("?days=7")).body.totals.events).toBe(10);
    await env.DB.prepare("DELETE FROM issues WHERE id = ?").bind(error).run();
    expect((await analytics("?days=7")).body.totals.events).toBe(2);
  });

  it("limits top issues while totals include all matches, batches reads and never writes", async () => {
    const web = await createProject("web");
    const items = Array.from({ length: 12 }, (_, index) => item({ fp: index.toString(16).padStart(16, "0"), count: index + 1 }));
    await ingest(web.key, items);
    const counted = countingEnv();
    const { body } = await analytics("?days=7", counted);
    expect(body.totals).toMatchObject({ events: 78, active_issues: 12 });
    expect(body.top_issues).toHaveLength(10);
    expect(body.top_issues[0].events).toBe(12);
    expect(counted.queries()).toBe(1);
    expect(counted.rowsWritten()).toBe(0);
    expect(counted.sqls.every((sql) => !/samples|usage_daily/.test(sql))).toBe(true);
    const plan = await env.DB.prepare(`EXPLAIN QUERY PLAN SELECT d.day, SUM(d.count)
      FROM projects p CROSS JOIN issues i ON i.project_id = p.id
      CROSS JOIN issue_daily d ON d.issue_id = i.id AND d.day >= ? AND d.day <= ?
      GROUP BY d.day`).bind(TODAY - 6, TODAY).all<{ detail: string }>();
    expect(plan.results.some((row) => /SEARCH d USING PRIMARY KEY .*issue_id=.*day>.*day</.test(row.detail))).toBe(true);
    expect(plan.results.some((row) => /SCAN d/.test(row.detail))).toBe(false);
  });
});
