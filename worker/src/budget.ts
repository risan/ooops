export const DAY_MS = 86_400_000;

export const clock = { now: () => Date.now() };

export type CachedProject = {
  id: number;
  daily_item_cap: number;
  daily_new_issue_cap: number;
  max_issues: number;
};

// Per-isolate memory. It saves D1 queries; it is never the source of truth,
// so losing it (a new isolate) only costs one extra query.
export const memory = {
  projects: new Map<string, { project: CachedProject | null; expires: number }>(),
  overCapUntil: new Map<number, number>(),
  newIssuesBlockedUntil: new Map<number, number>(),
  budgetExhaustedUntil: 0,
  storageFullUntil: 0,
};

export function resetMemoryState(): void {
  memory.projects.clear();
  memory.overCapUntil.clear();
  memory.newIssuesBlockedUntil.clear();
  memory.budgetExhaustedUntil = 0;
  memory.storageFullUntil = 0;
}

export function forgetProjectKey(key: string): void {
  memory.projects.delete(key);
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

// D1 fails every query once the account's free daily row limits are used up:
// "Your account has exceeded D1's free tier daily row write limit ...".
export function isDailyLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);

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
// UNIQUE (project_id, fingerprint) index entry; the usage upsert is the +1.
// It must never be lower than D1's meta.rows_written (see budget tests).
export function estimateWrites(plan: WritePlan): number {
  return plan.newIssues * 2 + plan.existingIssues + plan.samples + plan.dailyRows + 1;
}
