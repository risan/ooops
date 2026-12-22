import { clock, memory, recordSystemWrites, rowsWrittenBy, writeRoom } from "./budget";
import { ORIGIN } from "./http";

const INTERVAL_MS = 30 * 60_000;
const MAX_ISSUES = 200;
const MAX_LISTED = 20;
// Clearing a mark writes the issue row and at most its index entry.
const ROWS_PER_MARK = 2;

type Waiting = {
  id: number;
  alert: string;
  project_name: string;
  level: string;
  type: string | null;
  message: string;
  count: number;
  last_release: string | null;
  regressed_at: number | null;
  traffic: number;
};

export type AlertResult = { sent: number; rowsWritten: number };

// Anyone with a public key chooses this text, and mail clients turn even bare
// domains and addresses into links.
export function plain(text: string, max: number): string {
  const line = text.normalize("NFKC").replace(/[\p{C}\p{Z}]+/gu, " ").trim();
  const cut = [...line].slice(0, max).join("");

  return cut.replace(/(?<=\S)[:@.。](?=\S)/gu, "[$&]");
}

function quantity(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function describe(issue: Waiting): string {
  const title = issue.type ? `${plain(issue.type, 100)}: ${plain(issue.message, 200)}` : plain(issue.message, 200);
  const facts = [
    issue.project_name,
    issue.level,
    quantity(issue.count, "event"),
    issue.last_release && `release ${plain(issue.last_release, 60)}`,
    issue.traffic === 1 && "likely bot",
  ];

  return [
    `${issue.regressed_at === null ? "NEW" : "RETURNED"}  ${title}`,
    `  ${facts.filter(Boolean).join(" | ")}`,
    `  ${ORIGIN}/#/issue/${issue.id}`,
  ].join("\n");
}

export function compose(issues: Waiting[]): { subject: string; text: string } {
  const returned = issues.filter((issue) => issue.regressed_at !== null).length;
  const created = issues.length - returned;
  const counts = [created > 0 && quantity(created, "new issue"), returned > 0 && quantity(returned, "returned issue")];
  const parts = issues.slice(0, MAX_LISTED).map(describe);

  if (issues.length > MAX_LISTED) {
    parts.push(`And ${issues.length - MAX_LISTED} more: ${ORIGIN}/#/issues`);
  }

  return { subject: `Ooops! ${counts.filter(Boolean).join(", ")}`, text: `${parts.join("\n\n")}\n` };
}

// Sends one email for the issues waiting for an alert. The marks are cleared
// after the send: a crash in between repeats an email instead of losing one.
export async function runAlerts(env: Env, scheduledTime: number, now: number = clock.now()): Promise<AlertResult> {
  const nothing = { sent: 0, rowsWritten: 0 };

  if (!env.EMAIL || !env.ALERT_EMAIL || !env.ALERT_FROM || memory.budgetExhaustedUntil > now) {
    return nothing;
  }

  const db = env.DB;
  // CROSS JOIN makes SQLite check the interval before it reads any issue.
  const { results: waiting } = await db
    .prepare(
      `SELECT i.id, i.alert, p.name AS project_name, i.level, i.type, i.message, i.count, i.last_release, i.regressed_at, i.traffic
       FROM cleanup_state s CROSS JOIN issues i INDEXED BY issues_alert JOIN projects p ON p.id = i.project_id
       WHERE s.id = 1 AND s.last_alert_at <= ?2 AND i.alert IS NOT NULL AND i.status = 'open'
       ORDER BY i.last_seen DESC, i.id DESC LIMIT ?1`,
    )
    .bind(MAX_ISSUES, scheduledTime - INTERVAL_MS)
    .all<Waiting>();

  if (waiting.length === 0) {
    return nothing;
  }

  // writeRoom keeps one row back for the usage record; one more is the claim.
  const { room } = await writeRoom(env, now, waiting.length * ROWS_PER_MARK + 2);
  const issues = waiting.slice(0, Math.max(0, Math.floor((room - 1) / ROWS_PER_MARK)));

  if (issues.length === 0) {
    return nothing;
  }

  // Only one of two overlapping runs gets the interval.
  const claim = await db
    .prepare("UPDATE cleanup_state SET last_alert_at = ?1 WHERE id = 1 AND last_alert_at <= ?1 - ?2")
    .bind(scheduledTime, INTERVAL_MS)
    .run();

  if (claim.meta.changes === 0) {
    return nothing;
  }

  let written = rowsWrittenBy([claim]);

  try {
    try {
      await env.EMAIL.send({ from: env.ALERT_FROM, to: env.ALERT_EMAIL, ...compose(issues) });
    } catch (error) {
      // The name and code only: the message of a mail error can hold the address.
      const { name, code } = Object(error) as { name?: unknown; code?: unknown };
      console.error("alert mail failed", name, code);

      return { sent: 0, rowsWritten: written };
    }

    const cleared = await db
      .prepare("UPDATE issues SET alert = NULL WHERE alert IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(issues.map((issue) => issue.alert)))
      .run();
    written += rowsWrittenBy([cleared]);

    return { sent: issues.length, rowsWritten: written };
  } finally {
    await recordSystemWrites(db, now, written);
  }
}
