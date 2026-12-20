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
};

export function resetMemoryState(): void {
  memory.projects.clear();
}

export function dayOf(ms: number): number {
  return Math.floor(ms / DAY_MS);
}

export function startOfDay(ms: number): number {
  return dayOf(ms) * DAY_MS;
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
