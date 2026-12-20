import {
  DAY_MS,
  clock,
  dailyWriteBudget,
  dayOf,
  intVar,
  isDailyLimitError,
  memory,
  nextMidnight,
  recordSystemWrites,
  rowsWrittenBy,
  rowsWrittenToday,
} from "./budget";

const MAX_ISSUE_CHUNK = 100;
const MAX_ROUNDS = 20;
// An issue row, its UNIQUE index entry and up to 3 samples. Its daily rows
// are normally gone already: they expire long before the issue does.
const ROWS_PER_ISSUE = 5;

export type CleanupResult = { skipped: boolean; rowsWritten: number };

export async function runCleanup(env: Env, now: number = clock.now()): Promise<CleanupResult> {
  try {
    return await cleanup(env, now);
  } catch (error) {
    if (isDailyLimitError(error)) {
      memory.budgetExhaustedUntil = nextMidnight(now);

      return { skipped: true, rowsWritten: 0 };
    }

    throw error;
  }
}

async function cleanup(env: Env, now: number): Promise<CleanupResult> {
  const db = env.DB;
  const budget = dailyWriteBudget(env);
  const used = await rowsWrittenToday(db, now);

  if (memory.budgetExhaustedUntil > now || used >= budget) {
    return { skipped: true, rowsWritten: 0 };
  }

  let remaining = Math.min(intVar(env.CLEANUP_MAX_ROWS, 5000), budget - used);
  let written = 0;
  const today = dayOf(now);
  const issueCutoff = now - intVar(env.ISSUE_RETENTION_DAYS, 90) * DAY_MS;
  // Keep the last RETENTION_DAYS days, today included.
  const dayCutoff = today - intVar(env.RETENTION_DAYS, 30) + 1;

  // Issues past retention, then issues whose project was deleted (a project
  // delete that stopped between chunks).
  const issueSets = [
    { select: "SELECT id FROM issues WHERE last_seen < ? ORDER BY id LIMIT ?", binds: (chunk: number) => [issueCutoff, chunk] },
    {
      select: "SELECT i.id FROM issues i LEFT JOIN projects p ON p.id = i.project_id WHERE p.id IS NULL ORDER BY i.id LIMIT ?",
      binds: (chunk: number) => [chunk],
    },
  ];

  for (const set of issueSets) {
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      const chunk = Math.min(MAX_ISSUE_CHUNK, Math.floor(remaining / ROWS_PER_ISSUE));

      if (chunk < 1) {
        break;
      }

      const results = await db.batch([
        db.prepare(`DELETE FROM samples WHERE issue_id IN (${set.select})`).bind(...set.binds(chunk)),
        db.prepare(`DELETE FROM issue_daily WHERE issue_id IN (${set.select})`).bind(...set.binds(chunk)),
        db.prepare(`DELETE FROM issues WHERE id IN (${set.select})`).bind(...set.binds(chunk)),
      ]);
      const rows = rowsWrittenBy(results);
      written += rows;
      remaining -= rows;

      if (results[2]!.meta.changes < chunk) {
        break;
      }
    }
  }

  // Undo drift in issue_count (concurrent batches can both count one new
  // issue). One COUNT per project, and only changed rows are written.
  if (remaining > 0) {
    const result = await db
      .prepare(
        `UPDATE projects SET issue_count = (SELECT COUNT(*) FROM issues WHERE issues.project_id = projects.id)
         WHERE issue_count != (SELECT COUNT(*) FROM issues WHERE issues.project_id = projects.id)`,
      )
      .run();
    written += rowsWrittenBy([result]);
    remaining -= rowsWrittenBy([result]);
  }

  // Joining from issues keeps the reads near the issue count: one primary
  // key seek per issue instead of a scan of every daily row.
  if (remaining > 0) {
    const result = await db
      .prepare(
        `DELETE FROM issue_daily WHERE (issue_id, day) IN (
           SELECT d.issue_id, d.day FROM issues i JOIN issue_daily d ON d.issue_id = i.id AND d.day < ?1 LIMIT ?2)`,
      )
      .bind(dayCutoff, remaining)
      .run();
    written += rowsWrittenBy([result]);
    remaining -= rowsWrittenBy([result]);
  }

  if (remaining > 0) {
    const result = await db
      .prepare(
        `DELETE FROM usage_daily WHERE (day, project_id) IN (
           SELECT day, project_id FROM usage_daily WHERE day < ?1 LIMIT ?2)`,
      )
      .bind(dayCutoff, remaining)
      .run();
    written += rowsWrittenBy([result]);
  }

  await recordSystemWrites(db, now, written);

  return { skipped: false, rowsWritten: written };
}
