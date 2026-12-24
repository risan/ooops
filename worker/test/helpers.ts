import { applyD1Migrations, createExecutionContext, reset, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import worker from "../src/index";
import { clock, resetMemoryState } from "../src/budget";

export const BASE = "https://localhost";
export const DAY_MS = 86_400_000;
// 2026-12-20 12:00:00 UTC
export const NOON = Date.UTC(2026, 11, 20, 12, 0, 0);

export async function resetAll(): Promise<void> {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  resetMemoryState();
  setNow(NOON);
}

export function setNow(ms: number): void {
  clock.now = () => ms;
}

let keyCounter = 0;

export async function createProject(
  name: string,
  fields: { daily_item_cap?: number; daily_new_issue_cap?: number; max_issues?: number } = {},
): Promise<{ id: number; key: string }> {
  keyCounter += 1;
  const key = keyCounter.toString(16).padStart(32, "a");
  const row = await env.DB.prepare(
    `INSERT INTO projects (name, public_key, daily_item_cap, daily_new_issue_cap, max_issues, created_at)
     VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
  )
    .bind(name, key, fields.daily_item_cap ?? 5000, fields.daily_new_issue_cap ?? 200, fields.max_issues ?? 2000, NOON)
    .first<{ id: number }>();

  return { id: row!.id, key };
}

export type CountingEnv = Env & { queries: () => number; batches: D1Result[][]; runs: D1Result[]; sqls: string[]; rowsWritten: () => number };

const REAL = Symbol("real statement");

// Wraps the D1 binding so a test can count round trips (each executed
// statement or batch) and read the results (meta) of every batch.
export function countingEnv(overrides: Partial<Env> = {}, db: D1Database = env.DB): CountingEnv {
  let queries = 0;
  const batches: D1Result[][] = [];
  const sqls: string[] = [];
  const runs: D1Result[] = [];

  function wrap(statement: D1PreparedStatement): D1PreparedStatement {
    return {
      [REAL]: statement,
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      first: (column?: string) => {
        queries += 1;

        return column === undefined ? statement.first() : statement.first(column);
      },
      run: async () => {
        queries += 1;
        const result = await statement.run();
        runs.push(result);

        return result;
      },
      all: () => {
        queries += 1;

        return statement.all();
      },
      raw: () => {
        queries += 1;

        return statement.raw();
      },
    } as unknown as D1PreparedStatement;
  }

  const counted = {
    prepare: (sql: string) => {
      sqls.push(sql);

      return wrap(db.prepare(sql));
    },
    async batch(statements: D1PreparedStatement[]) {
      queries += 1;
      const real = statements.map((statement) => (statement as unknown as { [REAL]: D1PreparedStatement })[REAL]);
      const results = await db.batch(real);
      batches.push(results);

      return results;
    },
    exec(sql: string) {
      queries += 1;

      return db.exec(sql);
    },
  } as unknown as D1Database;

  const rowsWritten = () =>
    [...batches.flat(), ...runs].reduce((sum, result) => sum + (result.meta.rows_written ?? 0), 0);

  return { ...env, ...overrides, DB: counted, queries: () => queries, batches, runs, sqls, rowsWritten };
}

export async function call(request: Request, envValue: Env = env): Promise<Response> {
  const ctx = createExecutionContext();
  const response = await worker.fetch(request as Request<unknown, IncomingRequestCfProperties>, envValue, ctx);
  await waitOnExecutionContext(ctx);

  return response;
}

export type Item = {
  fp?: unknown;
  level?: unknown;
  type?: unknown;
  message?: unknown;
  count?: unknown;
  visits?: unknown;
  first_ts?: unknown;
  last_ts?: unknown;
  sample?: unknown;
};

export function item(fields: Item = {}): Item {
  return {
    fp: "0123456789abcdef",
    level: "error",
    type: "TypeError",
    message: "x is undefined",
    count: 1,
    first_ts: clock.now(),
    last_ts: clock.now(),
    ...fields,
  };
}

export function ingestRequest(key: string, body: unknown, init: RequestInit = {}): Request {
  const text = typeof body === "string" ? body : JSON.stringify(body);

  return new Request(`${BASE}/api/ingest?key=${key}`, {
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    body: text,
    ...init,
  });
}

export function ingest(key: string, items: Item[], envValue: Env = env, extra: Record<string, unknown> = {}): Promise<Response> {
  return call(ingestRequest(key, { release: "1.0.0", environment: "test", sdk: "test", ...extra, items }), envValue);
}

export async function tableCounts(): Promise<Record<string, number>> {
  const tables = ["projects", "issues", "samples", "issue_daily", "usage_daily"];
  const counts: Record<string, number> = {};

  for (const table of tables) {
    const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
    counts[table] = row!.n;
  }

  return counts;
}

export async function issueRow(projectId: number, fp: string) {
  return env.DB.prepare("SELECT * FROM issues WHERE project_id = ? AND fingerprint = ?")
    .bind(projectId, fp)
    .first<Record<string, unknown> & { id: number; count: number; status: string; sample_seq: number }>();
}

export const PASSWORD = "test-password-0123456789";

export function adminRequest(method: string, path: string, options: { cookie?: string; origin?: string | null; body?: unknown } = {}): Request {
  const headers = new Headers();

  if (options.cookie) {
    headers.set("Cookie", options.cookie);
  }

  const origin = options.origin === undefined ? BASE : options.origin;

  if (origin !== null) {
    headers.set("Origin", origin);
  }

  let body: string | undefined;

  if (options.body !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(options.body);
  }

  return new Request(`${BASE}${path}`, { method, headers, body });
}

export async function login(envValue: Env = env, password = PASSWORD): Promise<string> {
  const response = await call(adminRequest("POST", "/api/login", { body: { password } }), envValue);

  if (response.status !== 200) {
    throw new Error(`login failed: ${response.status}`);
  }

  const setCookie = response.headers.get("Set-Cookie") ?? "";

  return setCookie.split(";")[0]!;
}
