import {
  DAY_MS,
  clock,
  dayOf,
  intVar,
  isDailyLimitError,
  memory,
  nextMidnight,
  recordSystemWrites,
  rowsWrittenBy,
  writeRoom,
} from "./budget";

const MAX_ISSUE_CHUNK = 100;
// Each round is one D1 query; Workers Free allows 50 per invocation.
const MAX_ROUNDS = 10;
// Worst case for one issue in a chunk: its row, its UNIQUE index entry and
// 3 samples. Its daily rows are deleted first, in their own bounded statement.
export const ROWS_PER_ISSUE = 5;

export type DeleteResult = { written: number; finished: boolean; outOfRoom: boolean };

// Deletes the issues `where` matches (alias `i`) with their daily rows and
// samples, writing at most `room` rows.
export async function deleteIssues(db: D1Database, where: string, binds: unknown[], room: number): Promise<DeleteResult> {
  if (room < 1) {
    return { written: 0, finished: false, outOfRoom: true };
  }

  const daily = await db
    .prepare(
      `DELETE FROM issue_daily WHERE (issue_id, day) IN (
         SELECT d.issue_id, d.day FROM issues i JOIN issue_daily d ON d.issue_id = i.id WHERE ${where} LIMIT ?)`,
    )
    .bind(...binds, room)
    .run();
  let written = rowsWrittenBy([daily]);

  if (daily.meta.changes >= room) {
    return { written, finished: false, outOfRoom: true };
  }

  const chunkSelect = `SELECT i.id FROM issues i WHERE ${where} ORDER BY i.id LIMIT ?`;

  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const chunk = Math.min(MAX_ISSUE_CHUNK, Math.floor((room - written) / ROWS_PER_ISSUE));

    if (chunk < 1) {
      return { written, finished: false, outOfRoom: true };
    }

    const results = await db.batch([
      // Normally nothing: only rows an ingest added since the statement above.
      db.prepare(`DELETE FROM issue_daily WHERE issue_id IN (${chunkSelect})`).bind(...binds, chunk),
      db.prepare(`DELETE FROM samples WHERE issue_id IN (${chunkSelect})`).bind(...binds, chunk),
      db.prepare(`DELETE FROM issues WHERE id IN (${chunkSelect})`).bind(...binds, chunk),
    ]);
    written += rowsWrittenBy(results);

    if (results[2]!.meta.changes < chunk) {
      return { written, finished: true, outOfRoom: false };
    }
  }

  return { written, finished: false, outOfRoom: false };
}

export type CleanupResult = { skipped: boolean; rowsWritten: number };

// The cron runs hourly. Each run keeps this share of the daily budget back
// for ingest.
const BUDGET_RESERVE = 0.1;
const DAILY_PASS_HOUR_UTC = 3;

export async function runCleanup(env: Env, scheduledTime: number, now: number = clock.now()): Promise<CleanupResult> {
  try {
    return await cleanup(env, now, new Date(scheduledTime).getUTCHours() === DAILY_PASS_HOUR_UTC);
  } catch (error) {
    if (isDailyLimitError(error)) {
      memory.budgetExhaustedUntil = nextMidnight(now);

      return { skipped: true, rowsWritten: 0 };
    }

    throw error;
  }
}

// dailyPass: the 03:00 UTC run, which also applies issue retention and
// recomputes issue_count. Every run sweeps issues of deleted projects, old
// daily rows and old usage rows.
async function cleanup(env: Env, now: number, dailyPass: boolean): Promise<CleanupResult> {
  const db = env.DB;
  const { room } = await writeRoom(env, now, intVar(env.CLEANUP_MAX_ROWS, 5000), BUDGET_RESERVE);

  if (memory.budgetExhaustedUntil > now || room < 1) {
    return { skipped: true, rowsWritten: 0 };
  }

  let written = 0;
  const today = dayOf(now);
  const issueCutoff = now - intVar(env.ISSUE_RETENTION_DAYS, 90) * DAY_MS;
  // Keep the last RETENTION_DAYS days, today included.
  const dayCutoff = today - intVar(env.RETENTION_DAYS, 30) + 1;

  // Issues past retention, then issues whose project was deleted (a project
  // delete that stopped between calls).
  if (dailyPass) {
    const old = await deleteIssues(db, "i.last_seen < ?", [issueCutoff], room - written);
    written += old.written;
  }

  const orphans = await deleteIssues(db, "NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = i.project_id)", [], room - written);
  written += orphans.written;

  // Undo drift in issue_count (concurrent batches can both count one new
  // issue). One COUNT per project; only changed rows are written, at most
  // the room left.
  if (dailyPass && room - written > 0) {
    const result = await db
      .prepare(
        `UPDATE projects SET issue_count = (SELECT COUNT(*) FROM issues WHERE issues.project_id = projects.id)
         WHERE id IN (
           SELECT id FROM projects WHERE issue_count != (SELECT COUNT(*) FROM issues WHERE issues.project_id = projects.id) LIMIT ?)`,
      )
      .bind(room - written)
      .run();
    written += rowsWrittenBy([result]);
  }

  // Joining from issues keeps the reads near the issue count: one primary
  // key seek per issue instead of a scan of every daily row.
  if (room - written > 0) {
    const result = await db
      .prepare(
        `DELETE FROM issue_daily WHERE (issue_id, day) IN (
           SELECT d.issue_id, d.day FROM issues i JOIN issue_daily d ON d.issue_id = i.id AND d.day < ?1 LIMIT ?2)`,
      )
      .bind(dayCutoff, room - written)
      .run();
    written += rowsWrittenBy([result]);
  }

  if (room - written > 0) {
    const result = await db
      .prepare(
        `DELETE FROM usage_daily WHERE (day, project_id) IN (
           SELECT day, project_id FROM usage_daily WHERE day < ?1 LIMIT ?2)`,
      )
      .bind(dayCutoff, room - written)
      .run();
    written += rowsWrittenBy([result]);
  }

  await recordSystemWrites(db, now, written);

  return { skipped: false, rowsWritten: written };
}
