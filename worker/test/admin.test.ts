import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { DAY_MS, NOON, adminRequest, call, countingEnv, createProject, ingest, ingestRequest, item, login, resetAll, setNow, tableCounts } from "./helpers";

const TODAY = Math.floor(NOON / DAY_MS);

let cookie: string;

beforeEach(async () => {
  await resetAll();
  cookie = await login();
});

async function admin(method: string, path: string, body?: unknown) {
  const response = await call(adminRequest(method, path, { cookie, body }));
  const text = await response.text();

  return { status: response.status, body: text ? JSON.parse(text) : null };
}

async function systemRowsWritten(): Promise<number> {
  const row = await env.DB.prepare("SELECT COALESCE(SUM(rows_written), 0) AS n FROM usage_daily WHERE project_id = 0").first<{ n: number }>();

  return row!.n;
}

function ingestRequestFor(key: string): Request {
  return ingestRequest(key, { items: [item()] });
}

function fp(n: number): string {
  return n.toString(16).padStart(16, "0");
}

describe("projects", () => {
  it("creates a project with a random 32-hex key", async () => {
    const created = await admin("POST", "/api/admin/projects", { name: "web" });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "web", daily_item_cap: 5000, daily_new_issue_cap: 200, max_issues: 2000 });
    expect(created.body.public_key).toMatch(/^[0-9a-f]{32}$/);

    const other = await admin("POST", "/api/admin/projects", { name: "api", daily_item_cap: 100 });
    expect(other.body.public_key).not.toBe(created.body.public_key);
    expect(other.body.daily_item_cap).toBe(100);

    expect((await ingest(created.body.public_key, [item()])).status).toBe(202);
  });

  it("rejects bad names and duplicates", async () => {
    await admin("POST", "/api/admin/projects", { name: "web" });

    expect((await admin("POST", "/api/admin/projects", { name: "web" })).status).toBe(409);
    expect((await admin("POST", "/api/admin/projects", { name: "" })).status).toBe(400);
    expect((await admin("POST", "/api/admin/projects", { name: "x".repeat(101) })).status).toBe(400);
    expect((await admin("POST", "/api/admin/projects", { name: "ok", daily_item_cap: 0 })).status).toBe(400);
    expect((await admin("POST", "/api/admin/projects", "nope")).status).toBe(400);
  });

  it("keeps only the host of a website address", async () => {
    const plain = await admin("POST", "/api/admin/projects", { name: "plain" });
    expect(plain.body.address).toBe("");

    const cases = [
      ["shop.example.com", "shop.example.com"],
      [" https://Shop.Example.com/cart?id=1 ", "shop.example.com"],
      ["http://user:secret@example.com/", "example.com"],
      ["localhost:3000", "localhost:3000"],
      ["shop.example.com/cart?back=https://example.com", "shop.example.com"],
      ["http://127.0.0.1:8080/", "127.0.0.1:8080"],
      [`https://example.com/?q=${"x".repeat(1000)}`, "example.com"],
      ["münchen.example", "xn--mnchen-3ya.example"],
      ["", ""],
    ];

    for (const [index, [address, stored]] of cases.entries()) {
      const created = await admin("POST", "/api/admin/projects", { name: `web ${index}`, address });
      expect(created.status).toBe(201);
      expect(created.body.address).toBe(stored);
      expect((await admin("PATCH", `/api/admin/projects/${plain.body.id}`, { address })).body.address).toBe(stored);
    }

    const bad = [
      "two words", "https://", "https:///shop", "https://.", "https:/shop.example.com", "/checkout", "shop..example.com", "-shop.example.com",
      "ftp://files.example.com/a", "javascript:alert(1)", "javascript://abc", "mailto:a@example.com", 5, null,
      `${"a".repeat(64)}.com`, `${"a.".repeat(127)}com`,
    ];

    for (const address of bad) {
      expect([address, (await admin("PATCH", `/api/admin/projects/${plain.body.id}`, { address })).status]).toEqual([address, 400]);
      expect([address, (await admin("POST", "/api/admin/projects", { name: "bad", address })).status]).toEqual([address, 400]);
    }

    const listed = await admin("GET", "/api/admin/projects");
    expect(listed.body.projects.map(({ name, address }: { name: string; address: string }) => [name, address])).toEqual([
      ["plain", ""], ["web 0", "shop.example.com"], ["web 1", "shop.example.com"], ["web 2", "example.com"], ["web 3", "localhost:3000"], ["web 4", "shop.example.com"],
      ["web 5", "127.0.0.1:8080"], ["web 6", "example.com"], ["web 7", "xn--mnchen-3ya.example"], ["web 8", ""],
    ]);
  });

  it("renames a project and keeps its key, but not to a taken name", async () => {
    const web = await createProject("web");
    await createProject("api");
    const path = `/api/admin/projects/${web.id}`;

    const renamed = await admin("PATCH", path, { name: " Web Shop " });
    expect(renamed.status).toBe(200);
    expect(renamed.body).toMatchObject({ name: "Web Shop", public_key: web.key });
    expect((await ingest(web.key, [item()])).status).toBe(202);

    expect((await admin("PATCH", path, { name: "api", rotate_key: true })).status).toBe(409);
    expect((await admin("PATCH", path, { name: " " })).status).toBe(400);
    expect((await admin("PATCH", path, { name: "x".repeat(101) })).status).toBe(400);
    expect((await ingest(web.key, [item()])).status).toBe(202);
  });

  it("lists projects with today's usage", async () => {
    const web = await createProject("web");
    await createProject("api");
    await ingest(web.key, [item(), item({ fp: fp(2) })]);

    const listed = await admin("GET", "/api/admin/projects");

    expect(listed.status).toBe(200);
    expect(listed.body.projects.map((project: { name: string }) => project.name)).toEqual(["api", "web"]);
    const webRow = listed.body.projects.find((project: { name: string }) => project.name === "web");
    expect(webRow).toMatchObject({ id: web.id, public_key: web.key, today_items: 2, today_dropped: 0 });
    expect(webRow.today_rows_written).toBeGreaterThan(0);
  });

  it("changes caps", async () => {
    const web = await createProject("web", { daily_item_cap: 1 });
    await ingest(web.key, [item({ fp: fp(1) })]);
    expect((await ingest(web.key, [item({ fp: fp(2) })])).status).toBe(429);

    const patched = await admin("PATCH", `/api/admin/projects/${web.id}`, { daily_item_cap: 10, daily_new_issue_cap: 5, max_issues: 50 });

    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ daily_item_cap: 10, daily_new_issue_cap: 5, max_issues: 50 });
    expect((await ingest(web.key, [item({ fp: fp(2) })])).status).toBe(202);
    expect((await admin("PATCH", `/api/admin/projects/${web.id}`, { daily_item_cap: -1 })).status).toBe(400);
    expect((await admin("PATCH", "/api/admin/projects/999", { daily_item_cap: 5 })).status).toBe(404);
  });

  it("rotates the key and the old key stops working", async () => {
    const web = await createProject("web");
    expect((await ingest(web.key, [item()])).status).toBe(202);

    const rotated = await admin("PATCH", `/api/admin/projects/${web.id}`, { rotate_key: true });

    expect(rotated.status).toBe(200);
    expect(rotated.body.public_key).toMatch(/^[0-9a-f]{32}$/);
    expect(rotated.body.public_key).not.toBe(web.key);
    expect((await ingest(web.key, [item()])).status).toBe(401);
    expect((await ingest(rotated.body.public_key, [item()])).status).toBe(202);
  });

  it("deletes a project with its issues, samples and daily rows", async () => {
    const web = await createProject("web");
    const api = await createProject("api");
    await ingest(web.key, [item({ sample: { n: 1 } }), item({ fp: fp(2) })]);
    await ingest(api.key, [item({ sample: { n: 1 } })]);

    const deleted = await admin("DELETE", `/api/admin/projects/${web.id}`);

    expect(deleted).toEqual({ status: 200, body: { done: true } });
    expect((await ingest(web.key, [item()])).status).toBe(401);
    const counts = await tableCounts();
    expect(counts).toMatchObject({ projects: 1, issues: 1, samples: 1, issue_daily: 1 });
  });

  it("deletes a big project in chunks across calls", async () => {
    const web = await createProject("web");
    const api = await createProject("api");
    await ingest(api.key, [item()]);
    // 200 issues with 30 daily rows each: over 6,000 rows.
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200)
       INSERT INTO issues (project_id, fingerprint, level, message, count, first_seen, last_seen)
       SELECT ?, printf('%016x', i), 'error', 'm', 1, ?, ? FROM n`,
    )
      .bind(web.id, NOON, NOON)
      .run();
    await env.DB.prepare(
      `WITH RECURSIVE d(j) AS (SELECT 0 UNION ALL SELECT j + 1 FROM d WHERE j < 29)
       INSERT INTO issue_daily (issue_id, day, count)
       SELECT issues.id, ? - d.j, 1 FROM issues, d WHERE issues.project_id = ?`,
    )
      .bind(TODAY, web.id)
      .run();

    async function deleteCall() {
      const counted = countingEnv();
      const response = await call(adminRequest("DELETE", `/api/admin/projects/${web.id}`, { cookie }), counted);

      // Every row D1 wrote in this call, the usage record included.
      expect(counted.rowsWritten()).toBeLessThanOrEqual(5000);

      return (await response.json()) as { done: boolean; retry_after?: number };
    }

    const first = await deleteCall();
    expect(first).toEqual({ done: false });
    expect((await admin("GET", "/api/admin/projects")).body.projects).toHaveLength(1);

    let calls = 1;
    let done = false;

    while (!done && calls < 10) {
      done = (await deleteCall()).done;
      calls += 1;
    }

    expect(done).toBe(true);
    const counts = await tableCounts();
    expect(counts).toMatchObject({ projects: 1, issues: 1, issue_daily: 1 });
  });

  it("stops a project delete at the write budget and says when to retry", async () => {
    const web = await createProject("web");
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10)
       INSERT INTO issues (project_id, fingerprint, level, message, count, first_seen, last_seen)
       SELECT ?, printf('%016x', i), 'error', 'm', 1, ?, ? FROM n`,
    )
      .bind(web.id, NOON, NOON)
      .run();
    await env.DB.prepare("INSERT INTO issue_daily (issue_id, day, count) SELECT id, ?, 1 FROM issues").bind(TODAY).run();
    await env.DB.prepare("INSERT INTO usage_daily (day, project_id, rows_written) VALUES (?, 999, 990)").bind(TODAY).run();
    const budgetEnv = { ...env, DAILY_WRITE_BUDGET: "1000" };

    const first = await call(adminRequest("DELETE", `/api/admin/projects/${web.id}`, { cookie }), budgetEnv);

    expect(await first.json()).toEqual({ done: false, retry_after: 12 * 3600 });
    const used = await env.DB.prepare("SELECT SUM(rows_written) AS n FROM usage_daily WHERE day = ?").bind(TODAY).first<{ n: number }>();
    expect(used!.n).toBeLessThanOrEqual(1000);
    expect((await tableCounts()).issues).toBeGreaterThan(0);

    const counted = countingEnv({ DAILY_WRITE_BUDGET: "1000" });
    await env.DB.prepare("UPDATE usage_daily SET rows_written = 1000 WHERE project_id = 999").run();
    const second = await call(adminRequest("DELETE", `/api/admin/projects/${web.id}`, { cookie }), counted);

    expect(second.status).toBe(429);
    expect(second.headers.get("Retry-After")).toBe(String(12 * 3600));
    expect(await second.json()).toEqual({ error: expect.any(String), retry_after: 12 * 3600 });
    expect(counted.rowsWritten()).toBe(0);
  });

  it("deletes nothing and answers 429 when the budget is used up before the call", async () => {
    const web = await createProject("web");
    await env.DB.prepare("INSERT INTO usage_daily (day, project_id, rows_written) VALUES (?, 999, 1000)").bind(TODAY).run();

    const response = await call(adminRequest("DELETE", `/api/admin/projects/${web.id}`, { cookie }), { ...env, DAILY_WRITE_BUDGET: "1000" });

    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: expect.any(String), retry_after: 12 * 3600 });
    expect((await tableCounts()).projects).toBe(1);
    expect((await call(ingestRequestFor(web.key))).status).toBe(202);
  });

  it("never reuses the id of a deleted project", async () => {
    const first = await admin("POST", "/api/admin/projects", { name: "web" });
    await ingest(first.body.public_key, [item()]);
    // Leave an issue behind, as a project delete that stopped between chunks would.
    await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(first.body.id).run();

    const second = await admin("POST", "/api/admin/projects", { name: "api" });

    expect(second.body.id).not.toBe(first.body.id);
    const listed = await admin("GET", "/api/admin/projects");
    expect(listed.body.projects[0]).toMatchObject({ name: "api", today_items: 0 });
    expect((await admin("GET", `/api/admin/issues?project_id=${second.body.id}`)).body.total).toBe(0);
  });

  it("records admin writes under project 0", async () => {
    const created = await admin("POST", "/api/admin/projects", { name: "web" });
    const afterCreate = await systemRowsWritten();
    expect(afterCreate).toBeGreaterThan(0);

    await admin("PATCH", `/api/admin/projects/${created.body.id}`, { daily_item_cap: 9 });
    const afterPatch = await systemRowsWritten();
    expect(afterPatch).toBeGreaterThan(afterCreate);

    await admin("DELETE", `/api/admin/projects/${created.body.id}`);
    expect(await systemRowsWritten()).toBeGreaterThan(afterPatch);
  });
});

describe("issues", () => {
  async function seed() {
    const web = await createProject("web");
    await ingest(web.key, [
      item({ fp: fp(1), message: "alpha failed", count: 5, sample: { n: 1 } }),
      item({ fp: fp(2), level: "warning", message: "beta 100% slow_path", count: 1 }),
    ]);
    setNow(NOON + 60_000);
    await ingest(web.key, [item({ fp: fp(3), level: "info", type: "Log", message: "gamma", count: 2 })]);

    return web;
  }

  it("lists a project's issues sorted by last seen or count", async () => {
    const web = await seed();

    const byLastSeen = await admin("GET", `/api/admin/issues?project_id=${web.id}`);
    expect(byLastSeen.status).toBe(200);
    expect(byLastSeen.body.total).toBe(3);
    expect(byLastSeen.body.issues[0]).toMatchObject({ fingerprint: fp(3), level: "info", type: "Log", message: "gamma", count: 2, status: "open" });

    const byCount = await admin("GET", `/api/admin/issues?project_id=${web.id}&sort=count`);
    expect(byCount.body.issues.map((issue: { count: number }) => issue.count)).toEqual([5, 2, 1]);
  });

  it("counts statuses before pagination across live projects, respecting search and level", async () => {
    const web = await seed();
    const app = await createProject("app");
    await ingest(app.key, [item({ fp: fp(1), message: "alpha again", count: 9 })]);
    await env.DB.prepare("UPDATE issues SET status = 'resolved' WHERE project_id = ? AND fingerprint = ?")
      .bind(web.id, fp(1)).run();
    await env.DB.prepare("UPDATE issues SET status = 'ignored' WHERE level = 'warning'").run();

    const all = await admin("GET", "/api/admin/issues?project_id=all&sort=count&limit=1");
    expect(all.body).toMatchObject({
      total: 4,
      counts: { open: 2, ignored: 1, resolved: 1 },
      issues: [{ project_id: app.id, project_name: "app", count: 9 }],
    });
    const filtered = await admin("GET", "/api/admin/issues?project_id=all&status=open&q=alpha&level=error");
    expect(filtered.body).toMatchObject({ total: 1, counts: { open: 1, resolved: 1, ignored: 0 } });
    expect(filtered.body.issues).toHaveLength(1);

    await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(app.id).run();
    const remaining = await admin("GET", "/api/admin/issues?project_id=all&status=open");
    expect(remaining.body).toMatchObject({ total: 1, counts: { open: 1, resolved: 1, ignored: 1 } });
    expect(remaining.body.issues[0].project_name).toBe("web");
  });

  it("filters by status, level and text", async () => {
    const web = await seed();
    const one = await env.DB.prepare("SELECT id FROM issues WHERE fingerprint = ?").bind(fp(1)).first<{ id: number }>();
    await admin("PATCH", `/api/admin/issues/${one!.id}`, { status: "resolved" });

    const resolved = await admin("GET", `/api/admin/issues?project_id=${web.id}&status=resolved`);
    expect(resolved.body.issues.map((issue: { fingerprint: string }) => issue.fingerprint)).toEqual([fp(1)]);

    const warnings = await admin("GET", `/api/admin/issues?project_id=${web.id}&level=warning`);
    expect(warnings.body.issues.map((issue: { fingerprint: string }) => issue.fingerprint)).toEqual([fp(2)]);

    const text = await admin("GET", `/api/admin/issues?project_id=${web.id}&q=ALPHA`);
    expect(text.body.issues.map((issue: { fingerprint: string }) => issue.fingerprint)).toEqual([fp(1)]);

    const byType = await admin("GET", `/api/admin/issues?project_id=${web.id}&q=log`);
    expect(byType.body.issues.map((issue: { fingerprint: string }) => issue.fingerprint)).toEqual([fp(3)]);
  });

  it("treats LIKE wildcards in the search text literally", async () => {
    const web = await seed();

    for (const [q, expected] of [
      ["100%", [fp(2)]],
      ["%", [fp(2)]],
      ["slow_path", [fp(2)]],
      ["_", [fp(2)]],
      ["\\", []],
    ] as const) {
      const found = await admin("GET", `/api/admin/issues?project_id=${web.id}&q=${encodeURIComponent(q)}`);
      expect(found.body.issues.map((issue: { fingerprint: string }) => issue.fingerprint), q).toEqual(expected);
    }
  });

  it("pages with limit and offset", async () => {
    const web = await seed();

    const first = await admin("GET", `/api/admin/issues?project_id=${web.id}&sort=count&limit=2`);
    const second = await admin("GET", `/api/admin/issues?project_id=${web.id}&sort=count&limit=2&offset=2`);

    expect(first.body.issues.map((issue: { count: number }) => issue.count)).toEqual([5, 2]);
    expect(second.body.issues.map((issue: { count: number }) => issue.count)).toEqual([1]);
    expect(second.body.total).toBe(3);
  });

  it("rejects bad list parameters", async () => {
    const web = await seed();

    for (const query of ["", "project_id=x", `project_id=${web.id}&status=nope`, `project_id=${web.id}&level=fatal`, `project_id=${web.id}&sort=name`, `project_id=${web.id}&limit=101`, `project_id=${web.id}&limit=0`, `project_id=${web.id}&offset=-1`]) {
      expect((await admin("GET", `/api/admin/issues?${query}`)).status, query).toBe(400);
    }
  });

  it("shows an issue with samples and 30 days of daily counts", async () => {
    const web = await seed();
    const one = await env.DB.prepare("SELECT id FROM issues WHERE fingerprint = ?").bind(fp(1)).first<{ id: number }>();
    await env.DB.prepare("INSERT INTO issue_daily (issue_id, day, count) VALUES (?, ?, 7), (?, ?, 9)")
      .bind(one!.id, TODAY - 29, one!.id, TODAY - 30)
      .run();

    const detail = await admin("GET", `/api/admin/issues/${one!.id}`);

    expect(detail.status).toBe(200);
    expect(detail.body.issue).toMatchObject({ id: one!.id, project_id: web.id, project_name: "web", message: "alpha failed", count: 5 });
    expect(detail.body.samples).toEqual([{ slot: 0, ts: NOON, release: "1.0.0", environment: "test", data: { n: 1 } }]);
    expect(detail.body.daily).toEqual([
      { day: TODAY - 29, count: 7 },
      { day: TODAY, count: 5 },
    ]);
    expect(detail.body.today).toBe(TODAY);
    expect((await admin("GET", "/api/admin/issues/999")).status).toBe(404);
  });

  it("sets status", async () => {
    await seed();
    const one = await env.DB.prepare("SELECT id FROM issues WHERE fingerprint = ?").bind(fp(1)).first<{ id: number }>();
    const before = await systemRowsWritten();

    const patched = await admin("PATCH", `/api/admin/issues/${one!.id}`, { status: "ignored" });

    expect(patched).toEqual({ status: 200, body: { ok: true, id: one!.id, status: "ignored", count: 5, visits: null, visits_since: null, ignore_until: null, ignore_count: null, resolved_after: null } });
    const row = await env.DB.prepare("SELECT status FROM issues WHERE id = ?").bind(one!.id).first();
    expect(row).toEqual({ status: "ignored" });
    expect(await systemRowsWritten()).toBeGreaterThan(before);
    expect((await admin("PATCH", `/api/admin/issues/${one!.id}`, { status: "gone" })).status).toBe(400);
    expect((await admin("PATCH", "/api/admin/issues/999", { status: "open" })).status).toBe(404);
  });

  it("deletes an issue with its rows", async () => {
    await seed();
    const one = await env.DB.prepare("SELECT id FROM issues WHERE fingerprint = ?").bind(fp(1)).first<{ id: number }>();

    const deleted = await admin("DELETE", `/api/admin/issues/${one!.id}`);

    expect(deleted).toEqual({ status: 200, body: { ok: true } });
    const counts = await tableCounts();
    expect(counts).toMatchObject({ issues: 2, samples: 0, issue_daily: 2 });
    const project = await env.DB.prepare("SELECT issue_count FROM projects").first();
    expect(project).toEqual({ issue_count: 2 });
    expect((await admin("DELETE", `/api/admin/issues/${one!.id}`)).status).toBe(404);
  });
});

describe("usage", () => {
  it("shows rows written against the budget and items against caps", async () => {
    const web = await createProject("web", { daily_item_cap: 10 });
    await ingest(web.key, [item(), item({ fp: fp(2) })]);
    const rows = await env.DB.prepare("SELECT SUM(rows_written) AS n FROM usage_daily WHERE day = ?").bind(TODAY).first<{ n: number }>();

    const usage = await admin("GET", "/api/admin/usage");

    expect(usage.status).toBe(200);
    expect(usage.body).toMatchObject({
      day: TODAY,
      budget: 50000,
      counts_only_at: 40000,
      rows_written: rows!.n,
      system_rows_written: 0,
    });
    expect(usage.body.projects).toEqual([
      { id: web.id, name: "web", items: 2, daily_item_cap: 10, dropped: 0, rows_written: rows!.n },
    ]);
  });
});

describe("routing", () => {
  it("maps D1 daily limit errors to 429", async () => {
    const failing = {
      prepare: () => {
        throw new Error("D1_ERROR: Your account has exceeded D1's free tier daily row read limit.");
      },
      batch: async () => {
        throw new Error("D1_ERROR: Your account has exceeded D1's free tier daily row read limit.");
      },
    } as unknown as D1Database;

    const response = await call(adminRequest("GET", "/api/admin/usage", { cookie }), { ...env, DB: failing });

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe(String(12 * 3600));
  });

  it("answers unknown admin routes with 404", async () => {
    expect((await admin("GET", "/api/admin/nope")).status).toBe(404);
    expect((await admin("GET", "/api/admin/issues/abc")).status).toBe(404);
  });
});
