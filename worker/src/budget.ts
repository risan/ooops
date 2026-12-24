export const DAY_MS = 86_400_000;

export const clock = { now: () => Date.now() };

export type CachedProject = {
  id: number;
  daily_item_cap: number;
  daily_new_issue_cap: number;
  max_issues: number;
  // Empty: every environment sends emails.
  alert_environments: string[];
};

// Per-isolate memory. It saves D1 queries; it is never the source of truth,
// so losing it (a new isolate) only costs one extra query.
export const memory = {
  projects: new Map<string, { project: CachedProject | null; expires: number }>(),
  // The cap a flag was set under: a cache refresh that shows another cap
  // drops the flag.
  overCap: new Map<number, { until: number; cap: number }>(),
  budgetExhaustedUntil: 0,
  storageFullUntil: 0,
};

export function resetMemoryState(): void {
  memory.projects.clear();
  memory.overCap.clear();
  memory.budgetExhaustedUntil = 0;
  memory.storageFullUntil = 0;
}

// Called after an admin change to a project (caps, key, delete) so this
// isolate stops using what it remembered about it. Other isolates catch up
// when their 60 s project cache expires.
export function forgetProject(projectId: number): void {
  for (const [key, entry] of memory.projects) {
    if (entry.project?.id === projectId) {
      memory.projects.delete(key);
    }
  }

  memory.overCap.delete(projectId);
}

// Admin actions and cleanup add their real rows written under project 0,
// plus one for this upsert.
export async function recordSystemWrites(db: D1Database, now: number, rowsWritten: number): Promise<void> {
  if (rowsWritten <= 0) {
    return;
  }

  await systemWrites(db, now, rowsWritten).run();
}

// The statement alone, for a transaction with the writes that it counts.
export function systemWrites(db: D1Database, now: number, rowsWritten: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO usage_daily (day, project_id, rows_written) VALUES (?1, 0, ?2)
       ON CONFLICT (day, project_id) DO UPDATE SET rows_written = rows_written + excluded.rows_written`,
    )
    .bind(dayOf(now), rowsWritten + 1);
}

export function rowsWrittenBy(results: D1Result[]): number {
  return results.reduce((sum, result) => sum + (result.meta.rows_written ?? 0), 0);
}

export function dayOf(ms: number): number {
  return Math.floor(ms / DAY_MS);
}

export function startOfDay(ms: number): number {
  return dayOf(ms) * DAY_MS;
}

export function nextMidnight(ms: number): number {
  return startOfDay(ms) + DAY_MS;
}

export function secondsUntil(until: number, now: number): number {
  return Math.max(1, Math.ceil((until - now) / 1000));
}

export function dailyWriteBudget(env: Env): number {
  return intVar(env.DAILY_WRITE_BUDGET, 50_000);
}

export async function rowsWrittenToday(db: D1Database, now: number): Promise<number> {
  const row = await db
    .prepare("SELECT COALESCE(SUM(rows_written), 0) AS total FROM usage_daily WHERE day = ?")
    .bind(dayOf(now))
    .first<{ total: number }>();

  return row?.total ?? 0;
}

export type WriteRoom = { room: number; budgetBound: boolean };

// Rows a delete call or cron run may write: its own limit or the budget left
// today (holding back `reserveShare` of it), whichever is lower, less one for
// the usage record written afterwards. budgetBound: the budget, not the own
// limit, is what bounds it, so more room only comes after 00:00 UTC.
export async function writeRoom(env: Env, now: number, maxRows: number, reserveShare = 0): Promise<WriteRoom> {
  const budget = dailyWriteBudget(env);
  const used = await rowsWrittenToday(env.DB, now);
  const budgetLeft = Math.floor(budget * (1 - reserveShare)) - used;

  return { room: Math.max(0, Math.min(maxRows, budgetLeft) - 1), budgetBound: budgetLeft <= maxRows };
}

// D1 fails every query once the account's free daily row limits are used up:
// "Your account has exceeded D1's free tier daily row write limit ...".
export function isDailyLimitError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();

  return message.includes("exceeded") && message.includes("daily row");
}

export function intVar(value: string | undefined, fallback: number): number {
  const parsed = Number(value);

  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }

  return Math.floor(parsed);
}

export type WritePlan = {
  newIssues: number;
  existingIssues: number;
  samples: number;
  dailyRows: number;
};

// Rows written by one ingest write batch. A new issue costs its row plus its
// UNIQUE (project_id, fingerprint) index entry; the usage upsert is the +1,
// and a batch that creates issues also bumps projects.issue_count.
// The usage upsert adds the rows for alert marks. The sum must never be lower
// than D1's meta.rows_written (see budget tests).
export function estimateWrites(plan: WritePlan): number {
  const issueCount = plan.newIssues > 0 ? 1 : 0;

  return plan.newIssues * 2 + plan.existingIssues + plan.samples + plan.dailyRows + issueCount + 1;
}
