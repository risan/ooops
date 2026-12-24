import { type Problem, composeTrouble, quantity, time } from "./alert-mail";
import { DAY_MS, clock, dailyWriteBudget, dayOf, intVar, isDailyLimitError, nextMidnight, recordSystemWrites, rowsWrittenBy, startOfDay } from "./budget";
import { type MailEnv, canMail, sendMail } from "./mail";

const RETRY_MS = 30 * 60_000;
// How long a run still looks at the day before: for what happened after its last
// run, and for an email that failed then.
const LATE_MS = 60 * 60_000;
const ITEMS_SHARE = 0.9;
// When D1 refuses every query, nothing can remember that an email went out. So
// it goes out at these times (UTC), of which the last one is just before the
// limit starts again.
const REFUSED_TIMES = new Set(["07:55", "15:55", "23:55"]);

// The keys in `sent` start with their UTC day.
type State = { sent?: string[]; busy_until?: number };
type ProjectUsage = {
  day: number;
  id: number;
  name: string;
  items: number;
  dropped: number;
  new_issues: number;
  issue_count: number;
  daily_item_cap: number;
  daily_new_issue_cap: number;
  max_issues: number;
};

// Sends one email about the problems of Ooops! itself that today's emails have
// not named yet, and returns their keys. It also runs when the write budget is
// used up, because that is when it matters most.
export async function runTrouble(env: Env, scheduledTime: number, now: number = clock.now()): Promise<string[]> {
  if (!canMail(env)) {
    return [];
  }

  try {
    return await sendTrouble(env, now);
  } catch (error) {
    if (!isDailyLimitError(error)) {
      throw error;
    }

    if (!REFUSED_TIMES.has(new Date(scheduledTime).toISOString().slice(11, 16))) {
      return [];
    }

    const refused: Problem = {
      key: "refused",
      title: "Ooops! records no errors: Cloudflare refuses its database",
      detail: `The daily D1 limit of your Cloudflare account is used up. Other apps in the account count too. It starts again ${time(nextMidnight(now))}.`,
      page: "usage",
    };

    return (await sendMail(env, composeTrouble([refused]))) ? [refused.key] : [];
  }
}

async function sendTrouble(env: MailEnv, now: number): Promise<string[]> {
  const db = env.DB;
  const today = dayOf(now);
  const firstDay = now - startOfDay(now) < LATE_MS ? today - 1 : today;
  const [stateResult, usageResult, projectsResult] = await db.batch<Record<string, unknown>>([
    db.prepare("SELECT trouble FROM cleanup_state WHERE id = 1"),
    db.prepare("SELECT day, SUM(rows_written) AS total FROM usage_daily WHERE day BETWEEN ? AND ? GROUP BY day").bind(firstDay, today),
    db.prepare(
      `SELECT u.day, p.id, p.name, p.issue_count, p.daily_item_cap, p.daily_new_issue_cap, p.max_issues, u.items, u.dropped, u.new_issues
       FROM usage_daily u JOIN projects p ON p.id = u.project_id WHERE u.day BETWEEN ? AND ? ORDER BY u.day, p.name`,
    ).bind(firstDay, today),
  ]);
  const stored = String(stateResult!.results[0]?.trouble ?? "{}");
  const state = JSON.parse(stored) as State;

  if ((state.busy_until ?? 0) > now) {
    return [];
  }

  const sent = (state.sent ?? []).filter((key) => Number.parseInt(key, 10) >= today - 1);
  const problems = [
    ...storageProblems(env, usageResult!.meta.size_after ?? 0, today),
    ...(usageResult!.results as { day: number; total: number }[]).flatMap(({ day, total }) => budgetProblems(env, total, day, today)),
    ...(projectsResult!.results as ProjectUsage[]).flatMap((project) => projectProblems(project, today)),
  ].filter(({ key }) => !sent.includes(key));

  if (problems.length === 0) {
    return [];
  }

  // Only one of two overlapping runs changes the text that both have read. When
  // the send fails, or the Worker stops here, a later run tries again.
  const change = (from: string, to: State) =>
    db.prepare("UPDATE cleanup_state SET trouble = ?2 WHERE id = 1 AND trouble = ?1").bind(from, JSON.stringify(to)).run();
  const claimed: State = { sent, busy_until: now + RETRY_MS };
  const claim = await change(stored, claimed);

  if (claim.meta.changes === 0) {
    return [];
  }

  let written = rowsWrittenBy([claim]);

  try {
    if (!(await sendMail(env, composeTrouble(problems)))) {
      return [];
    }

    const keys = problems.map(({ key }) => key);
    // The email about 100% makes the one about 80% useless.
    const implied = keys.filter((key) => key.endsWith(":budget-100")).map((key) => key.replace(":budget-100", ":budget-80"));
    written += rowsWrittenBy([await change(JSON.stringify(claimed), { sent: [...sent, ...keys, ...implied] })]);

    return keys;
  } finally {
    await recordSystemWrites(db, now, written);
  }
}

function storageProblems(env: Env, size: number, today: number): Problem[] {
  const softBytes = intVar(env.STORAGE_SOFT_BYTES, 400_000_000);

  if (size <= softBytes) {
    return [];
  }

  return [{
    key: `${today}:storage`,
    title: "Ooops! saves no new errors: its storage is full",
    detail: `The database holds ${megabytes(size)} MB, over its limit of ${megabytes(softBytes)} MB. Known issues are still counted, without details. Delete projects or issues, or raise STORAGE_SOFT_BYTES.`,
    page: "projects",
  }];
}

// A day that is over only matters for what was lost on it: the limits that end
// with the day are free again.
function budgetProblems(env: Env, rowsWritten: number, day: number, today: number): Problem[] {
  const budget = dailyWriteBudget(env);
  const reset = time((day + 1) * DAY_MS);

  if (rowsWritten >= budget) {
    return [{
      key: `${day}:budget-100`,
      title: day === today ? "Ooops! records no errors: today's write budget is used up" : "Ooops! recorded no errors for a while: its write budget was used up",
      detail: `It wrote all ${quantity(budget, "row")} of its budget for one day. ${day === today ? "It starts" : "It started"} again ${reset}.`,
      page: "usage",
    }];
  }

  if (day === today && rowsWritten >= budget * 0.8) {
    return [{
      key: `${day}:budget-80`,
      title: "Ooops! has used 80% of today's write budget",
      detail: `It still counts errors, but saves no more details until ${reset}. At 100% it stops recording.`,
      page: "usage",
    }];
  }

  return [];
}

function projectProblems(project: ProjectUsage, today: number): Problem[] {
  const { day, id, name, dropped } = project;
  const reset = time((day + 1) * DAY_MS);
  const used = (project.items + dropped) / project.daily_item_cap;
  const problems: Problem[] = [];

  if (used >= (day === today ? ITEMS_SHARE : 1)) {
    problems.push({
      key: `${day}:items-${id}`,
      title: `${name} has used ${Math.floor(used * 100)}% of its daily items`,
      detail: `At its limit of ${quantity(project.daily_item_cap, "item")}, Ooops! refuses its errors until ${reset}.`,
      page: "projects",
    });
  }

  if (dropped > 0) {
    problems.push({
      key: `${day}:dropped-${id}`,
      title: `${name} lost ${quantity(dropped, "new error")}`,
      detail: `${dropReason(project)} This was before ${reset}.`,
      page: "projects",
    });
  }

  return problems;
}

// The limits as they are now: ingest does not store which one it was.
function dropReason(project: ProjectUsage): string {
  if (project.issue_count >= project.max_issues) {
    return `It holds its limit of ${quantity(project.max_issues, "stored issue")}. Delete issues or raise the limit.`;
  }

  if (project.new_issues >= project.daily_new_issue_cap) {
    return `It reached its limit of ${quantity(project.daily_new_issue_cap, "new issue")} for one day.`;
  }

  return "The storage was full, or a limit was reached that has room again.";
}

function megabytes(bytes: number): string {
  return Math.round(bytes / 1_000_000).toLocaleString("en");
}
