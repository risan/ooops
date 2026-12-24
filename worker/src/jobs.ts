import { type LateJob, composeJobs } from "./alert-mail";
import { clock, dailyWriteBudget, dayOf, memory, recordSystemWrites, rowsWrittenBy } from "./budget";
import { json } from "./http";
import { canMail, sendMail } from "./mail";

export type Job = { name: string; every: number };

const MAX_JOBS = 20;
const MAX_NAME = 100;
const MIN_EVERY = 5;
const MAX_EVERY = 31 * 24 * 60;
const MINUTE_MS = 60_000;
const RETRY_MS = 30 * MINUTE_MS;
const MAX_LATE = 50;
const AFTER_EMAIL = 9_000_000_000_000_000;

export function parseJob(value: unknown): Job | string {
  const { name, every } = Object(value) as Record<string, unknown>;

  if (typeof name !== "string" || name.trim() === "" || name.length > MAX_NAME) {
    return `job name must be 1 to ${MAX_NAME} characters`;
  }

  if (typeof every !== "number" || !Number.isInteger(every) || every < MIN_EVERY || every > MAX_EVERY) {
    return `job every must be ${MIN_EVERY} to ${MAX_EVERY} minutes`;
  }

  return { name: name.trim(), every };
}

// A run takes a while and does not always start on the minute, so the next one is
// late after a tenth of its interval, but after 10 minutes at least and an hour at most.
function dueAt(now: number, every: number): number {
  return now + (every + Math.min(60, Math.max(10, every / 10))) * MINUTE_MS;
}

// The same rule as sendsMails in ingest.ts, on the row of the project, which can be
// newer than the one that ingest or the last report saw.
function watches(environment: string): string {
  return `(p.alert_environments = '[]' OR ${environment} IS NULL OR ${environment} IN (SELECT value FROM json_each(p.alert_environments)))`;
}

// Writes one row. None when the project is gone, has its limit of other jobs or
// just stopped to watch this environment, or when a newer report came first.
export function jobReport(db: D1Database, projectId: number, { name, every }: Job, environment: string | null, now: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO jobs (project_id, name, every, last_at, due_at, environment)
       SELECT id, ?2, ?3, ?4, ?5, ?6 FROM projects p WHERE id = ?1 AND ${watches("?6")} AND (
         EXISTS (SELECT 1 FROM jobs WHERE project_id = ?1 AND name = ?2) OR (SELECT COUNT(*) FROM jobs WHERE project_id = ?1) < ${MAX_JOBS})
       ON CONFLICT (project_id, name) DO UPDATE SET every = excluded.every, last_at = excluded.last_at, due_at = excluded.due_at,
         environment = excluded.environment, quiet_until = 0
       WHERE excluded.last_at >= last_at`,
    )
    .bind(projectId, name, every, now, dueAt(now, every), environment);
}

// Sends one email about the jobs that are late, once for each job until it
// reports again. Returns how many it named.
export async function runJobAlerts(env: Env, now: number = clock.now()): Promise<number> {
  if (!canMail(env) || memory.budgetExhaustedUntil > now) {
    return 0;
  }

  const db = env.DB;
  const claimedUntil = now + RETRY_MS;
  // Only one of two overlapping runs changes a job. When the send fails, or the
  // Worker stops here, a later run tries again. A report that was refused, because
  // a daily limit was reached, looks like a late job: so none is named on that day
  // and the next one.
  const claim = await db
    .prepare(
      `UPDATE jobs SET quiet_until = ?2 WHERE (project_id, name) IN (
         SELECT j.project_id, j.name FROM jobs j JOIN projects p ON p.id = j.project_id
         WHERE j.due_at <= ?1 AND j.quiet_until <= ?1 AND ${watches("j.environment")}
           AND NOT EXISTS (SELECT 1 FROM usage_daily WHERE day >= ?3 GROUP BY day HAVING SUM(rows_written) >= ?4)
           AND NOT EXISTS (SELECT 1 FROM usage_daily u WHERE u.day >= ?3 AND u.project_id = p.id
             AND u.items + u.dropped >= p.daily_item_cap)
         ORDER BY j.due_at LIMIT ${MAX_LATE})
       RETURNING project_id, name, every, last_at, (SELECT name FROM projects WHERE id = project_id) AS project_name`,
    )
    .bind(now, claimedUntil, dayOf(now) - 1, dailyWriteBudget(env))
    .run<LateJob>();
  const late = claim.results;

  if (late.length === 0) {
    return 0;
  }

  let written = rowsWrittenBy([claim]);

  try {
    if (!(await sendMail(env, composeJobs(late)))) {
      return 0;
    }

    // Not a job that reported while the email was sent: that set the time to 0.
    const named = await db
      .prepare(
        `UPDATE jobs SET quiet_until = ?2 WHERE quiet_until = ?3 AND (project_id, name) IN (
           SELECT value ->> 'project_id', value ->> 'name' FROM json_each(?1))`,
      )
      .bind(JSON.stringify(late), AFTER_EMAIL, claimedUntil)
      .run();
    written += rowsWrittenBy([named]);

    return late.length;
  } finally {
    await recordSystemWrites(db, now, written);
  }
}

export async function listJobs(env: Env): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT j.project_id, p.name AS project_name, j.name, j.every, j.last_at, j.due_at, (j.due_at <= ?1 AND ${watches("j.environment")}) AS late
     FROM jobs j JOIN projects p ON p.id = j.project_id ORDER BY late DESC, p.name, j.name`,
  )
    .bind(clock.now())
    .all<Record<string, unknown>>();

  return json({ jobs: results.map((job) => ({ ...job, late: job.late === 1 })) });
}

export async function deleteJob(env: Env, params: URLSearchParams): Promise<Response> {
  const removed = await env.DB.prepare("DELETE FROM jobs WHERE project_id = ? AND name = ?")
    .bind(Number(params.get("project_id")), params.get("name") ?? "")
    .run();

  if (removed.meta.changes === 0) {
    return json({ error: "not found" }, 404);
  }

  await recordSystemWrites(env.DB, clock.now(), rowsWrittenBy([removed]));

  return json({ ok: true });
}
