import { type Problem, composeTrouble, quantity, time } from "./alert-mail";
import { clock, dailyWriteBudget, dayOf, intVar, isDailyLimitError, nextMidnight, recordSystemWrites, rowsWrittenBy } from "./budget";
import { type MailEnv, canMail, sendMail } from "./mail";

const RETRY_MS = 30 * 60_000;
const ITEMS_SHARE = 0.9;
// When D1 refuses every query, nothing can remember that an email went out. So
// it goes out at these times (UTC), of which the last one is just before the
// limit starts again.
const REFUSED_TIMES = new Set(["07:55", "15:55", "23:55"]);

type State = { day?: number; sent?: string[]; busy_until?: number };
type ProjectUsage = {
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
  const [stateResult, usageResult, projectsResult] = await db.batch<Record<string, unknown>>([
    db.prepare("SELECT trouble FROM cleanup_state WHERE id = 1"),
    db.prepare("SELECT COALESCE(SUM(rows_written), 0) AS total FROM usage_daily WHERE day = ?").bind(today),
    db.prepare(
      `SELECT p.id, p.name, p.issue_count, p.daily_item_cap, p.daily_new_issue_cap, p.max_issues, u.items, u.dropped, u.new_issues
       FROM usage_daily u JOIN projects p ON p.id = u.project_id WHERE u.day = ? ORDER BY p.name`,
    ).bind(today),
  ]);
  const stored = String(stateResult!.results[0]?.trouble ?? "{}");
  const state = JSON.parse(stored) as State;

  if ((state.busy_until ?? 0) > now) {
    return [];
  }

  const sent = state.day === today ? (state.sent ?? []) : [];
  const problems = [
    ...accountProblems(env, Number(usageResult!.results[0]!.total), usageResult!.meta.size_after ?? 0, now),
    ...(projectsResult!.results as ProjectUsage[]).flatMap((project) => projectProblems(project, now)),
  ].filter(({ key }) => !sent.includes(key));

  if (problems.length === 0) {
    return [];
  }

  // Only one of two overlapping runs changes the text that both have read. When
  // the send fails, or the Worker stops here, a later run tries again.
  const change = (from: string, to: State) =>
    db.prepare("UPDATE cleanup_state SET trouble = ?2 WHERE id = 1 AND trouble = ?1").bind(from, JSON.stringify(to)).run();
  const claimed: State = { day: today, sent, busy_until: now + RETRY_MS };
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
    const implied = keys.includes("budget-100") ? ["budget-80"] : [];
    written += rowsWrittenBy([await change(JSON.stringify(claimed), { day: today, sent: [...sent, ...keys, ...implied] })]);

    return keys;
  } finally {
    await recordSystemWrites(db, now, written);
  }
}

function accountProblems(env: Env, rowsWritten: number, size: number, now: number): Problem[] {
  const budget = dailyWriteBudget(env);
  const softBytes = intVar(env.STORAGE_SOFT_BYTES, 400_000_000);
  const reset = time(nextMidnight(now));
  const problems: Problem[] = [];

  if (rowsWritten >= budget) {
    problems.push({
      key: "budget-100",
      title: "Ooops! records no errors: today's write budget is used up",
      detail: `It wrote all ${quantity(budget, "row")} of its budget for one day. It starts again ${reset}.`,
      page: "usage",
    });
  }

  if (size > softBytes) {
    problems.push({
      key: "storage",
      title: "Ooops! saves no new errors: its storage is full",
      detail: `The database holds ${megabytes(size)} MB, over its limit of ${megabytes(softBytes)} MB. Known issues are still counted, without details. Delete projects or issues, or raise STORAGE_SOFT_BYTES.`,
      page: "projects",
    });
  }

  if (rowsWritten >= budget * 0.8 && rowsWritten < budget) {
    problems.push({
      key: "budget-80",
      title: "Ooops! has used 80% of today's write budget",
      detail: `It still counts errors, but saves no more details until ${reset}. At 100% it stops recording.`,
      page: "usage",
    });
  }

  return problems;
}

function projectProblems(project: ProjectUsage, now: number): Problem[] {
  const { id, name, dropped } = project;
  const used = project.items + dropped;
  const problems: Problem[] = [];

  if (used >= project.daily_item_cap * ITEMS_SHARE) {
    problems.push({
      key: `items-${id}`,
      title: `${name} has used ${Math.floor((used / project.daily_item_cap) * 100)}% of its daily items`,
      detail: `At its limit of ${quantity(project.daily_item_cap, "item")}, Ooops! refuses its errors until ${time(nextMidnight(now))}.`,
      page: "projects",
    });
  }

  if (dropped > 0 && project.issue_count >= project.max_issues) {
    problems.push({
      key: `stored-${id}`,
      title: `${name} is full: ${quantity(dropped, "new error")} dropped today`,
      detail: `It holds its limit of ${quantity(project.max_issues, "stored issue")}. Delete issues or raise the limit.`,
      page: "projects",
    });
  } else if (dropped > 0 && project.new_issues >= project.daily_new_issue_cap) {
    problems.push({
      key: `new-${id}`,
      title: `${name} has too many new errors: ${dropped.toLocaleString("en")} dropped today`,
      detail: `It reached its limit of ${quantity(project.daily_new_issue_cap, "new issue")} for one day. New errors are recorded again ${time(nextMidnight(now))}.`,
      page: "projects",
    });
  }

  return problems;
}

function megabytes(bytes: number): string {
  return Math.round(bytes / 1_000_000).toLocaleString("en");
}
