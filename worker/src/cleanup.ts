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

const MAX_ISSUE_CHUNK = 200;
// Each round is up to three D1 queries, and a cron run calls this twice and
// may send alerts; Workers Free allows 50 queries per invocation.
const MAX_ROUNDS = 5;
// Worst case for one issue in a chunk: its row, its UNIQUE and alert index
// entries and 3 samples. Its daily rows are deleted first, in their own bounded statement.
// Each project in a chunk adds one row: its issue_count update.
export const ROWS_PER_ISSUE = 6;

export type DeleteResult = { written: number; finished: boolean; outOfRoom: boolean };

// Deletes the issues `where` matches (alias `i`, its one value as ?1) with their daily rows and
// samples, writing at most `room` rows.
export async function deleteIssues(db: D1Database, where: string, value: number | null, room: number): Promise<DeleteResult> {
  let written = 0;

  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    if (room - written < 1) {
      return { written, finished: false, outOfRoom: true };
    }

    const { results } = await db
      .prepare(`SELECT i.id, i.project_id FROM issues i WHERE ${where} ORDER BY i.id LIMIT ?2`)
      .bind(value, MAX_ISSUE_CHUNK)
      .all<{ id: number; project_id: number }>();

    if (results.length === 0) {
      return { written, finished: true, outOfRoom: false };
    }

    // The ids go in as one JSON array, because D1 allows 100 parameters.
    const ids = results.map((row) => row.id);
    // Every delete checks the condition again: an event may have brought an old
    // issue back since the SELECT, and its alert with it.
    const matching = `SELECT i.id FROM issues i WHERE i.id IN (SELECT value FROM json_each(?2)) AND (${where})`;
    const left = room - written;
    const daily = await db
      .prepare(
        `DELETE FROM issue_daily WHERE (issue_id, day) IN (
           SELECT issue_id, day FROM issue_daily WHERE issue_id IN (${matching}) LIMIT ?3)`,
      )
      .bind(value, JSON.stringify(ids), left)
      .run();
    written += rowsWrittenBy([daily]);

    if (daily.meta.changes >= left) {
      return { written, finished: false, outOfRoom: true };
    }

    const take = issuesThatFit(results, room - written);

    if (take < 1) {
      return { written, finished: false, outOfRoom: true };
    }

    const chunk = JSON.stringify(ids.slice(0, take));
    // An issue that got a daily row since the delete above waits for the next
    // round, so that these rows stay within the room.
    const ready = `(${matching} AND NOT EXISTS (SELECT 1 FROM issue_daily d WHERE d.issue_id = i.id))`;
    const deleted = await db.batch([
      // Before the deletes, which it counts. Rows of deleted projects match
      // nothing here.
      db
        .prepare(
          `UPDATE projects SET issue_count = MAX(0, issue_count - (
             SELECT COUNT(*) FROM issues WHERE issues.project_id = projects.id AND issues.id IN ${ready}))
           WHERE id IN (SELECT project_id FROM issues WHERE id IN ${ready})`,
        )
        .bind(value, chunk),
      db.prepare(`DELETE FROM samples WHERE issue_id IN ${ready}`).bind(value, chunk),
      db.prepare(`DELETE FROM issues WHERE id IN ${ready}`).bind(value, chunk),
    ]);
    written += rowsWrittenBy(deleted);

    if (deleted.at(-1)!.meta.changes === ids.length && ids.length < MAX_ISSUE_CHUNK) {
      return { written, finished: true, outOfRoom: false };
    }
  }

  return { written, finished: false, outOfRoom: false };
}

// The most leading issues whose worst-case rows (ROWS_PER_ISSUE each plus one
// per project among them) fit in `left`.
function issuesThatFit(issues: { project_id: number }[], left: number): number {
  const projects = new Set<number>();
  let take = 0;

  for (const issue of issues) {
    const projectRows = projects.has(issue.project_id) ? projects.size : projects.size + 1;

    if ((take + 1) * ROWS_PER_ISSUE + projectRows > left) {
      break;
    }

    projects.add(issue.project_id);
    take += 1;
  }

  return take;
}

// cleanup_state.backlog is a monotonic generation counter whose parity holds
// the flag: even is clear, odd is pending. Never resetting to 0 prevents an
// overlapping cleanup run from clearing a newer backlog (ABA).

// Moves to a strictly higher odd value so any cleanup run in progress cannot
// clear it when it finishes.
export async function markBacklog(db: D1Database): Promise<number> {
  const result = await db
    .prepare("UPDATE cleanup_state SET backlog = backlog + CASE WHEN backlog % 2 = 0 THEN 1 ELSE 2 END WHERE id = 1")
    .run();

  return rowsWrittenBy([result]);
}

async function ensureBacklog(db: D1Database): Promise<number> {
  const result = await db
    .prepare("UPDATE cleanup_state SET backlog = backlog + 1 WHERE id = 1 AND backlog % 2 = 0")
    .run();

  return rowsWrittenBy([result]);
}

// Clears only if backlog has not changed since this run started.
async function clearBacklog(db: D1Database, expected: number): Promise<number> {
  const result = await db
    .prepare("UPDATE cleanup_state SET backlog = backlog + 1 WHERE id = 1 AND backlog = ?1")
    .bind(expected)
    .run();

  return rowsWrittenBy([result]);
}

export type CleanupResult = { skipped: boolean; rowsWritten: number };

// Cleanup runs hourly. Each run keeps this share of the daily budget back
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

// dailyPass: the 03:00 UTC run, which does everything: issue retention,
// issues of deleted projects, the issue_count recompute, and daily and usage
// rows past retention. Other hourly runs read only the backlog flag, and work
// (issues of deleted projects, old daily rows) only while it is set.
async function cleanup(env: Env, now: number, dailyPass: boolean): Promise<CleanupResult> {
  const db = env.DB;

  if (memory.budgetExhaustedUntil > now) {
    return { skipped: true, rowsWritten: 0 };
  }

  const state = await db.prepare("SELECT backlog FROM cleanup_state WHERE id = 1").first<{ backlog: number }>();
  const initialBacklog = state?.backlog ?? 0;

  if (!dailyPass && initialBacklog % 2 === 0) {
    return { skipped: true, rowsWritten: 0 };
  }

  // One row is kept for the backlog flag update at the end.
  const room = (await writeRoom(env, now, intVar(env.CLEANUP_MAX_ROWS, 5000), BUDGET_RESERVE)).room - 1;

  if (room < 1) {
    return { skipped: true, rowsWritten: 0 };
  }

  let written = 0;
  let complete = true;
  const today = dayOf(now);
  const issueCutoff = now - intVar(env.ISSUE_RETENTION_DAYS, 90) * DAY_MS;
  // Keep the last RETENTION_DAYS days, today included.
  const dayCutoff = today - intVar(env.RETENTION_DAYS, 30) + 1;

  // A bounded statement: false when it used all the room it was given (more
  // may be left), or got none.
  async function boundedRun(sql: string, binds: unknown[]): Promise<boolean> {
    const left = room - written;

    if (left < 1) {
      return false;
    }

    const result = await db.prepare(sql).bind(...binds, left).run();
    written += rowsWrittenBy([result]);

    return result.meta.changes < left;
  }

  if (dailyPass) {
    const old = await deleteIssues(db, "i.last_seen < ?1", issueCutoff, room - written);
    written += old.written;
    complete = complete && old.finished;
  }

  // Issues whose project was deleted (a project delete that stopped early).
  const orphans = await deleteIssues(db, "NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = i.project_id)", null, room - written);
  written += orphans.written;
  complete = complete && orphans.finished;

  // Undo drift in issue_count (concurrent batches can both count one new
  // issue). One COUNT per project; only changed rows are written.
  if (dailyPass) {
    const recomputed = await boundedRun(
      `UPDATE projects SET issue_count = (SELECT COUNT(*) FROM issues WHERE issues.project_id = projects.id)
       WHERE id IN (
         SELECT id FROM projects WHERE issue_count != (SELECT COUNT(*) FROM issues WHERE issues.project_id = projects.id) LIMIT ?)`,
      [],
    );
    complete = complete && recomputed;
  }

  // Joining from issues keeps the reads near the issue count: one primary
  // key seek per issue instead of a scan of every daily row.
  const oldDaily = await boundedRun(
    `DELETE FROM issue_daily WHERE (issue_id, day) IN (
       SELECT d.issue_id, d.day FROM issues i JOIN issue_daily d ON d.issue_id = i.id AND d.day < ? LIMIT ?)`,
    [dayCutoff],
  );
  complete = complete && oldDaily;

  const oldMaps = await boundedRun(
    `DELETE FROM source_maps WHERE (project_id, release, asset) IN (
       SELECT project_id, release, asset FROM source_maps
       WHERE created_at < ? OR NOT EXISTS (SELECT 1 FROM projects WHERE id = project_id) LIMIT ?)`,
    [now - intVar(env.RETENTION_DAYS, 30) * DAY_MS],
  );
  complete = complete && oldMaps;

  if (dailyPass) {
    const oldUsage = await boundedRun(
      `DELETE FROM usage_daily WHERE (day, project_id) IN (
         SELECT day, project_id FROM usage_daily WHERE day < ? LIMIT ?)`,
      [dayCutoff],
    );
    complete = complete && oldUsage;
  }

  if (!complete) {
    written += await ensureBacklog(db);
  } else if (initialBacklog % 2 === 1) {
    written += await clearBacklog(db, initialBacklog);
  }

  await recordSystemWrites(db, now, written);

  return { skipped: false, rowsWritten: written };
}
