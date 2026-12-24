import { botName } from "./context";
import {
  DAY_MS,
  type CachedProject,
  clock,
  dailyWriteBudget,
  dayOf,
  estimateWrites,
  forgetProject,
  intVar,
  isDailyLimitError,
  memory,
  nextMidnight,
  secondsUntil,
  type WritePlan,
} from "./budget";
import { clientNumber } from "./client-version";
import { json, readLimitedBody } from "./http";
import { type Job, jobReport, parseJob } from "./jobs";

const KEY_PATTERN = /^[0-9a-f]{32}$/;
const FP_PATTERN = /^[0-9a-f]{8,64}$/;
const LEVELS = new Set(["error", "warning", "info"]);
const MAX_BODY_BYTES = 65_536;
const MAX_ITEMS = 50;
const MAX_COUNT = 1_000_000;
const MAX_MESSAGE = 1000;
const MAX_TYPE = 200;
const MAX_LABEL = 200;
const MAX_SAMPLE_BYTES = 8192;
const SAMPLE_SLOTS = 3;
const SAMPLE_INTERVAL_MS = 3_600_000;
// An open issue grows when today has this many events, and this many times
// those of its busiest day in the week before.
const GROWTH_MIN_EVENTS = 100;
const GROWTH_FACTOR = 5;
const GROWTH_DAYS = 7;
const MAX_ENVIRONMENTS = 10;
const PROJECT_CACHE_MS = 60_000;
const PROJECT_CACHE_SIZE = 100;
const CLAMP_MS = 86_400_000;
const STORAGE_RECHECK_MS = 600_000;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Expose-Headers": "Retry-After",
};

type Item = {
  fp: string;
  level: string;
  type: string | null;
  message: string;
  count: number;
  visits: number | null;
  // How many of the events came with a number of visits.
  visitEvents: number;
  firstTs: number;
  lastTs: number;
  sample: string | null;
  botCount: number;
};

type Batch = {
  release: string | null;
  environment: string | null;
  // When the page was loaded or the process started, by the server's clock.
  startedAt: number | null;
  client: number | null;
  // A batch reports either errors or one run of a job.
  job: Job | null;
  items: Item[];
};

type ExistingIssue = {
  fingerprint: string;
  status: string;
  sample_seq: number;
  last_sample_at: number;
  resolved_at: number | null;
  resolved_releases: string | null;
  count: number;
  ignore_until: number | null;
  ignore_count: number | null;
  quiet: number;
};

function reply(body: unknown, status: number): Response {
  return json(body, status, CORS_HEADERS);
}

export function preflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...CORS_HEADERS,
      "Access-Control-Allow-Methods": "POST",
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Max-Age": "86400",
    },
  });
}

export async function handleIngest(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return reply({ error: "method not allowed" }, 405);
  }

  const key = new URL(request.url).searchParams.get("key") ?? "";

  if (!KEY_PATTERN.test(key)) {
    return reply({ error: "unknown key" }, 401);
  }

  const now = clock.now();

  if (memory.budgetExhaustedUntil > now) {
    return tooMany("daily write budget used up", memory.budgetExhaustedUntil, now);
  }

  let text: string | null;

  try {
    text = await readLimitedBody(request, MAX_BODY_BYTES);
  } catch {
    // The client aborted or the body stream failed.
    return reply({ error: "could not read body" }, 400);
  }

  if (text === null) {
    return reply({ error: "body too large" }, 413);
  }

  const batch = parseBatch(text, now);

  if (typeof batch === "string") {
    return reply({ error: batch }, 400);
  }

  try {
    const project = await findProject(env.DB, key, now);

    if (!project) {
      return reply({ error: "unknown key" }, 401);
    }

    const overCapUntil = memory.overCap.get(project.id)?.until ?? 0;

    if (overCapUntil > now) {
      return tooMany("project daily item cap reached", overCapUntil, now);
    }

    if (batch.job) {
      return await writeJob(env, project, batch, batch.job, now);
    }

    return await writeBatch(env, project, batch, now);
  } catch (error) {
    if (isDailyLimitError(error)) {
      memory.budgetExhaustedUntil = nextMidnight(now);

      return tooMany("D1 daily limit reached", memory.budgetExhaustedUntil, now);
    }

    console.error("ingest failed", error);

    return reply({ error: "internal error" }, 500);
  }
}

function tooMany(error: string, until: number, now: number): Response {
  const retryAfter = secondsUntil(until, now);
  const response = reply({ error, retry_after: retryAfter }, 429);
  response.headers.set("Retry-After", String(retryAfter));

  return response;
}

function optionalLabel(value: unknown): string | null {
  // Not cut: two long names would become the same one.
  return typeof value === "string" && value !== "" && value.length <= MAX_LABEL ? value : null;
}

function clampTs(value: unknown, now: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return now;
  }

  return Math.min(now, Math.max(now - CLAMP_MS, Math.floor(value)));
}

function sampleJson(value: unknown): string | null {
  if (value === undefined || value === null || typeof value !== "object") {
    return null;
  }

  const text = JSON.stringify(value);

  if (new TextEncoder().encode(text).byteLength > MAX_SAMPLE_BYTES) {
    return null;
  }

  return text;
}

function parseItem(raw: unknown, now: number): Item | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return "item must be an object";
  }

  const value = raw as Record<string, unknown>;

  if (typeof value.fp !== "string" || !FP_PATTERN.test(value.fp)) {
    return "bad fp";
  }

  if (typeof value.level !== "string" || !LEVELS.has(value.level)) {
    return "bad level";
  }

  if (typeof value.count !== "number" || !Number.isInteger(value.count) || value.count < 1 || value.count > MAX_COUNT) {
    return "bad count";
  }

  const visits = value.visits ?? null;

  if (visits !== null && (typeof visits !== "number" || !Number.isInteger(visits) || visits < 0 || visits > value.count)) {
    return "bad visits";
  }

  if (typeof value.message !== "string") {
    return "bad message";
  }

  if (value.type !== undefined && value.type !== null && typeof value.type !== "string") {
    return "bad type";
  }

  const firstTs = clampTs(value.first_ts, now);
  const lastTs = clampTs(value.last_ts, now);

  return {
    fp: value.fp,
    level: value.level,
    type: typeof value.type === "string" ? value.type.slice(0, MAX_TYPE) : null,
    message: value.message.slice(0, MAX_MESSAGE),
    count: value.count,
    visits,
    visitEvents: visits === null ? 0 : value.count,
    firstTs: Math.min(firstTs, lastTs),
    lastTs: Math.max(firstTs, lastTs),
    sample: sampleJson(value.sample),
    botCount: botName(value.sample) ? value.count : 0,
  };
}

function parseBatch(text: string, now: number): Batch | string {
  let body: unknown;

  try {
    body = JSON.parse(text);
  } catch {
    return "bad json";
  }

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return "body must be an object";
  }

  const { items, release, environment, age, sdk, job } = body as Record<string, unknown>;
  const sender = {
    release: optionalLabel(release),
    environment: optionalLabel(environment),
    client: clientNumber(sdk),
    startedAt: typeof age === "number" && Number.isFinite(age) && age >= 0 ? now - age : null,
  };

  if (job !== undefined) {
    const parsed = items === undefined ? parseJob(job) : "send a job without items";

    return typeof parsed === "string" ? parsed : { ...sender, job: parsed, items: [] };
  }

  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_ITEMS) {
    return `items must be an array of 1 to ${MAX_ITEMS}`;
  }

  // Repeats of one fingerprint in a batch become one item so each issue gets
  // one upsert.
  const merged = new Map<string, Item>();

  for (const raw of items) {
    const parsed = parseItem(raw, now);

    if (typeof parsed === "string") {
      return parsed;
    }

    const seen = merged.get(parsed.fp);

    if (!seen) {
      merged.set(parsed.fp, parsed);
      continue;
    }

    seen.botCount += parsed.botCount;
    seen.count += parsed.count;
    seen.visits = parsed.visits === null ? seen.visits : (seen.visits ?? 0) + parsed.visits;
    seen.visitEvents += parsed.visitEvents;
    seen.firstTs = Math.min(seen.firstTs, parsed.firstTs);
    seen.lastTs = Math.max(seen.lastTs, parsed.lastTs);
    seen.sample = seen.sample ?? parsed.sample;
  }

  return { ...sender, job: null, items: [...merged.values()] };
}

async function findProject(db: D1Database, key: string, now: number): Promise<CachedProject | null> {
  const cached = memory.projects.get(key);

  if (cached && cached.expires > now) {
    return cached.project;
  }

  const row = await db
    .prepare("SELECT id, daily_item_cap, daily_new_issue_cap, max_issues, alert_environments FROM projects WHERE public_key = ?")
    .bind(key)
    .first<Omit<CachedProject, "alert_environments"> & { alert_environments: string }>();
  const project = row && { ...row, alert_environments: JSON.parse(row.alert_environments) as string[] };

  memory.projects.delete(key);

  if (memory.projects.size >= PROJECT_CACHE_SIZE) {
    const oldest = memory.projects.keys().next().value;

    if (oldest !== undefined) {
      memory.projects.delete(oldest);
    }
  }

  memory.projects.set(key, { project, expires: now + PROJECT_CACHE_MS });

  if (project && memory.overCap.get(project.id)?.cap !== project.daily_item_cap) {
    memory.overCap.delete(project.id);
  }

  return project;
}

// A resolved issue returns, unless the event comes from a client that started
// before the issue was resolved: a tab still running the old code. After "resolved
// in the next release", the release tells that: the ones known at that moment are old.
const NEW_CODE = `(resolved_at IS NULL OR CASE
  WHEN resolved_releases IS NOT NULL AND ?9 IS NOT NULL THEN NOT EXISTS (SELECT 1 FROM json_each(resolved_releases) WHERE value = ?9)
  ELSE ?13 IS NULL OR ?13 > resolved_at END)`;
const RETURNS = `(status = 'resolved' AND ${NEW_CODE})`;
// An ignored issue comes back when its time is over or its number of events is reached.
const IGNORE_ENDS = "(status = 'ignored' AND (ignore_until <= ?11 OR count + excluded.count >= ignore_count))";
const OPENS = `(${RETURNS} OR ${IGNORE_ENDS})`;
// The first event from an environment that sends emails, for an issue without one so far.
// An issue that returned quietly keeps resolved_at, so that an old tab does not count here.
const SPEAKS = `(?15 = 1 AND status = 'open' AND quiet = 1 AND ${NEW_CODE})`;
const NEW_MARK = "hex(randomblob(16))";

// The first event of an issue is at least one page visit, also when the visit was
// counted in an event that found no room.
// An issue that opens or speaks without a sample, because batches arrived together or only
// counts are stored, gets the next one at once: its last sample time becomes 0.
const ISSUE_UPSERT = `INSERT INTO issues (project_id, fingerprint, level, type, message, count, first_seen, last_seen, last_release, sample_seq, last_sample_at, bot_count, first_release, alert, environments, quiet, visits, visits_since, visit_events)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, CASE WHEN ?10 = 1 THEN ?11 ELSE 0 END, ?12, ?9, CASE WHEN ?3 != 'info' AND ?15 = 1 THEN ${NEW_MARK} END, CASE WHEN ?14 IS NULL THEN '[]' ELSE json_array(?14) END, 1 - ?15, MAX(?16, 1), CASE WHEN ?16 IS NOT NULL THEN ?7 END, ?17)
ON CONFLICT (project_id, fingerprint) DO UPDATE SET
  count = count + excluded.count,
  visits = CASE WHEN ?16 IS NULL THEN visits ELSE COALESCE(visits, 0) + ?16 END,
  visits_since = CASE WHEN ?16 IS NULL THEN visits_since ELSE COALESCE(visits_since, ?11) END,
  visit_events = visit_events + ?17,
  last_seen = MAX(last_seen, excluded.last_seen),
  last_release = COALESCE(excluded.last_release, last_release),
  bot_count = bot_count + excluded.bot_count,
  environments = CASE
    WHEN ?14 IS NULL OR json_array_length(environments) >= ${MAX_ENVIRONMENTS} OR EXISTS (SELECT 1 FROM json_each(environments) WHERE value = ?14)
    THEN environments ELSE json_insert(environments, '$[#]', ?14) END,
  first_release = COALESCE(first_release, last_release, excluded.first_release),
  regressed_at = CASE WHEN ${RETURNS} THEN ?11 ELSE regressed_at END,
  ignore_ended_at = CASE WHEN ${IGNORE_ENDS} THEN ?11 ELSE ignore_ended_at END,
  alert = CASE WHEN level != 'info' AND ((${OPENS} AND ?15 = 1) OR ${SPEAKS}) THEN ${NEW_MARK} ELSE alert END,
  quiet = CASE WHEN ${OPENS} THEN 1 - ?15 WHEN ${SPEAKS} THEN 0 ELSE quiet END,
  resolved_at = CASE WHEN (${RETURNS} AND ?15 = 1) OR ${SPEAKS} THEN NULL ELSE resolved_at END,
  resolved_releases = CASE WHEN (${RETURNS} AND ?15 = 1) OR ${SPEAKS} THEN NULL ELSE resolved_releases END,
  ignore_until = CASE WHEN ${IGNORE_ENDS} THEN NULL ELSE ignore_until END,
  ignore_count = CASE WHEN ${IGNORE_ENDS} THEN NULL ELSE ignore_count END,
  status = CASE WHEN ${OPENS} THEN 'open' ELSE status END,
  sample_seq = sample_seq + ?10,
  last_sample_at = CASE WHEN ?10 = 1 THEN ?11 WHEN ${OPENS} OR ${SPEAKS} THEN 0 ELSE last_sample_at END`;

// INSERT ... SELECT needs the WHERE clause for SQLite to parse the upsert.
const SAMPLE_UPSERT = `INSERT INTO samples (issue_id, slot, ts, release, environment, data)
SELECT id, ?1, ?2, ?3, ?4, ?5 FROM issues WHERE project_id = ?6 AND fingerprint = ?7
ON CONFLICT (issue_id, slot) DO UPDATE SET
  ts = excluded.ts, release = excluded.release, environment = excluded.environment, data = excluded.data`;

const DAILY_UPSERT = `INSERT INTO issue_daily (issue_id, day, count)
SELECT id, ?1, ?2 FROM issues WHERE project_id = ?3 AND fingerprint = ?4
ON CONFLICT (issue_id, day) DO UPDATE SET count = count + excluded.count`;

// Runs after the daily counts, in the same transaction, so batches that arrive
// together cannot both miss the limit. A new or returned issue just had its own
// alert, so its first day is left out. A mark that still waits is replaced: the
// mail then names the growth, also when a mail with the old mark is on its way.
// A quiet issue got only events of old code here, which send no email.
const GROWTH_UPDATE = `UPDATE issues SET alert = ${NEW_MARK}, grown_at = ?3, grown_from = c.busiest
FROM (
  SELECT i.id,
    (SELECT count FROM issue_daily WHERE issue_id = i.id AND day = ?4) AS today,
    COALESCE((SELECT MAX(count) FROM issue_daily WHERE issue_id = i.id AND day >= ?4 - ${GROWTH_DAYS} AND day < ?4), 0) AS busiest
  FROM issues i
  WHERE i.project_id = ?1 AND i.fingerprint IN (SELECT value FROM json_each(?2))
    AND i.status = 'open' AND i.quiet = 0 AND i.level != 'info' AND COALESCE(i.grown_at, 0) < ?4 * ${DAY_MS}
    AND MAX(i.first_seen, COALESCE(i.regressed_at, 0), COALESCE(i.ignore_ended_at, 0)) <= ?3 - ${DAY_MS}
) c
WHERE issues.id = c.id AND c.today >= MAX(${GROWTH_MIN_EVENTS}, ${GROWTH_FACTOR} * c.busiest)`;

const MAX_RELEASES = 100;

const RELEASE_ADD = `UPDATE projects SET releases = json_insert(
  CASE WHEN json_array_length(releases) >= ${MAX_RELEASES} THEN json_remove(releases, '$[0]') ELSE releases END, '$[#]', json_array(?2, ?3))
WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM json_each(releases) WHERE value ->> 0 = ?2)`;

// The rows for alert marks are counted here, because another batch may have set
// one since this batch read its issues: one index entry for each marked issue,
// and for a growing one its row again and the change of its entry.
const USAGE_UPSERT = `INSERT INTO usage_daily (day, project_id, rows_written, items, dropped, new_issues, client)
VALUES (?1, ?2, ?3 + (
  SELECT COALESCE(SUM((alert IS NOT NULL) + CASE WHEN grown_at = ?8 THEN 2 ELSE 0 END), 0)
  FROM issues WHERE project_id = ?2 AND fingerprint IN (SELECT value FROM json_each(?7))
), ?4, ?5, ?6, ?9)
ON CONFLICT (day, project_id) DO UPDATE SET
  rows_written = rows_written + excluded.rows_written,
  items = items + excluded.items,
  dropped = dropped + excluded.dropped,
  new_issues = new_issues + excluded.new_issues,
  client = NULLIF(MAX(COALESCE(client, 0), COALESCE(excluded.client, 0)), 0)`;

type Usage = { total: number; project_items: number; project_new_issues: number };

// Dropped items count toward the cap too, so a flood of new
// fingerprints past the new-issue caps stays bounded per project.
function readUsage(db: D1Database, projectId: number, today: number): D1PreparedStatement {
  return db
    .prepare(
      `SELECT COALESCE(SUM(rows_written), 0) AS total,
         COALESCE(SUM(CASE WHEN project_id = ?1 THEN items + dropped END), 0) AS project_items,
         COALESCE(SUM(CASE WHEN project_id = ?1 THEN new_issues END), 0) AS project_new_issues
       FROM usage_daily WHERE day = ?2`,
    )
    .bind(projectId, today);
}

// The answer when a daily limit leaves no room for `items` more items.
function overLimit(usage: Usage, project: CachedProject, items: number, budget: number, now: number): Response | null {
  if (usage.total >= budget) {
    memory.budgetExhaustedUntil = nextMidnight(now);

    return tooMany("daily write budget used up", memory.budgetExhaustedUntil, now);
  }

  if (usage.project_items + items > project.daily_item_cap) {
    // A smaller batch, or the report of a job, can still fit.
    if (usage.project_items >= project.daily_item_cap) {
      memory.overCap.set(project.id, { until: nextMidnight(now), cap: project.daily_item_cap });
    }

    return tooMany("project daily item cap reached", nextMidnight(now), now);
  }

  return null;
}

// An event without an environment sends emails: nothing says it should not.
function sendsMails(project: CachedProject, { environment }: Batch): boolean {
  return project.alert_environments.length === 0 || environment === null || project.alert_environments.includes(environment);
}

// A run counts as one item. Its two rows are the job and the usage.
async function writeJob(env: Env, project: CachedProject, batch: Batch, job: Job, now: number): Promise<Response> {
  // The same job on staging would hide that the real one stopped.
  if (!sendsMails(project, batch)) {
    return reply({ accepted: 0 }, 202);
  }

  const db = env.DB;
  const usage = (await readUsage(db, project.id, dayOf(now)).first<Usage>())!;
  const refused = overLimit(usage, project, 1, dailyWriteBudget(env), now);

  if (refused) {
    return refused;
  }

  const [written] = await db.batch([
    jobReport(db, project.id, job, batch.environment, now),
    db.prepare(
      `INSERT INTO usage_daily (day, project_id, rows_written, items, client) SELECT ?1, ?2, 2, 1, ?3 WHERE changes() = 1
       ON CONFLICT (day, project_id) DO UPDATE SET rows_written = rows_written + 2, items = items + 1,
         client = NULLIF(MAX(COALESCE(client, 0), COALESCE(excluded.client, 0)), 0)`,
    ).bind(dayOf(now), project.id, batch.client),
  ]);

  return written!.meta.changes === 0 ? reply({ error: "not stored: this project has too many jobs, is gone or just changed" }, 409) : reply({ accepted: 1 }, 202);
}

async function writeBatch(env: Env, project: CachedProject, batch: Batch, now: number): Promise<Response> {
  const db = env.DB;
  const today = dayOf(now);
  const budget = dailyWriteBudget(env);
  const fingerprints = batch.items.map((item) => item.fp);
  const placeholders = fingerprints.map((_, index) => `?${index + 2}`).join(", ");
  const [usageResult, existingResult, projectResult] = await db.batch<Usage | ExistingIssue | { issue_count: number; releases: string }>([
    readUsage(db, project.id, today),
    db
      .prepare(`SELECT fingerprint, status, sample_seq, last_sample_at, resolved_at, resolved_releases, count, ignore_until, ignore_count, quiet FROM issues WHERE project_id = ?1 AND fingerprint IN (${placeholders})`)
      .bind(project.id, ...fingerprints),
    // Not from the 60 s project cache: the count moves with every new issue.
    db.prepare("SELECT issue_count, releases FROM projects WHERE id = ?").bind(project.id),
  ]);
  const usage = usageResult!.results[0] as Usage;
  const stored = projectResult!.results[0] as { issue_count: number; releases: string } | undefined;

  // Deleted while this isolate still had its key cached.
  if (stored === undefined) {
    forgetProject(project.id);

    return reply({ error: "unknown key" }, 401);
  }

  const existing = new Map((existingResult!.results as ExistingIssue[]).map((row) => [row.fingerprint, row]));

  const refused = overLimit(usage, project, batch.items.length, budget, now);

  if (refused) {
    return refused;
  }

  const storageFull = memory.storageFullUntil > now;
  const countsOnly = storageFull || usage.total >= budget * 0.8;
  const allowedNew = storageFull
    ? 0
    : Math.max(0, Math.min(project.max_issues - stored.issue_count, project.daily_new_issue_cap - usage.project_new_issues));

  const sendsMail = sendsMails(project, batch);
  const plan: WritePlan = { newIssues: 0, existingIssues: 0, samples: 0, dailyRows: 0 };
  const statements: D1PreparedStatement[] = [];
  let accepted = 0;
  let dropped = 0;

  for (const item of batch.items) {
    const issue = existing.get(item.fp);

    if (!issue && plan.newIssues >= allowedNew) {
      dropped += 1;
      continue;
    }

    // Each reason for an email also stores a sample of the event that caused it.
    const opens = issue !== undefined && (
      isReturn(issue, batch) || ignoreEnds(issue, item.count, now) || (sendsMail && speaks(issue, batch))
    );
    const takeSample = !countsOnly && item.sample !== null && shouldSample(issue, opens, now);

    statements.push(
      db
        .prepare(ISSUE_UPSERT)
        .bind(
          project.id,
          item.fp,
          item.level,
          item.type,
          item.message,
          item.count,
          item.firstTs,
          item.lastTs,
          batch.release,
          takeSample ? 1 : 0,
          now,
          item.botCount,
          batch.startedAt,
          batch.environment,
          sendsMail ? 1 : 0,
          item.visits,
          item.visitEvents,
        ),
    );

    if (issue) {
      plan.existingIssues += 1;
    } else {
      plan.newIssues += 1;
    }

    if (takeSample) {
      const slot = issue ? issue.sample_seq % SAMPLE_SLOTS : 0;
      statements.push(
        db.prepare(SAMPLE_UPSERT).bind(slot, item.firstTs, batch.release, batch.environment, item.sample, project.id, item.fp),
      );
      plan.samples += 1;
    }

    if (!countsOnly) {
      statements.push(db.prepare(DAILY_UPSERT).bind(dayOf(item.lastTs), item.count, project.id, item.fp));
      plan.dailyRows += 1;
    }

    accepted += 1;
  }

  if (plan.newIssues > 0) {
    statements.push(db.prepare("UPDATE projects SET issue_count = issue_count + ? WHERE id = ?").bind(plan.newIssues, project.id));
  }

  const fingerprintList = JSON.stringify(fingerprints);

  // Without daily counts there is nothing to compare.
  if (!countsOnly && sendsMail) {
    statements.push(db.prepare(GROWTH_UPDATE).bind(project.id, fingerprintList, now, today));
  }

  const newRelease = batch.release !== null && !(JSON.parse(stored.releases) as [string, number][]).some(([name]) => name === batch.release);

  if (newRelease) {
    statements.push(db.prepare(RELEASE_ADD).bind(project.id, batch.release, now));
  }

  const estimate = estimateWrites(plan) + Number(newRelease);
  statements.push(db.prepare(USAGE_UPSERT).bind(today, project.id, estimate, accepted, dropped, plan.newIssues, fingerprintList, now, batch.client));
  const results = await db.batch(statements);

  noteStorageSize(env, results, now);

  if (usage.project_items + batch.items.length >= project.daily_item_cap) {
    memory.overCap.set(project.id, { until: nextMidnight(now), cap: project.daily_item_cap });
  }

  if (usage.total + estimate >= budget) {
    memory.budgetExhaustedUntil = nextMidnight(now);
  }

  if (dropped > 0) {
    return reply({ accepted, dropped }, 202);
  }

  return reply({ accepted }, 202);
}

function noteStorageSize(env: Env, results: D1Result[], now: number): void {
  const softBytes = intVar(env.STORAGE_SOFT_BYTES, 400_000_000);
  const size = Math.max(0, ...results.map((result) => result.meta.size_after ?? 0));

  if (size > softBytes) {
    memory.storageFullUntil = now + STORAGE_RECHECK_MS;
  }
}

// The same rule as RETURNS, on the row as it was read. The upsert decides;
// this only chooses the sample and the write estimate.
function isReturn(issue: ExistingIssue, batch: Batch): boolean {
  return issue.status === "resolved" && runsNewCode(issue, batch);
}

// The same as SPEAKS, for an event from an environment that sends emails.
function speaks(issue: ExistingIssue, batch: Batch): boolean {
  return issue.status === "open" && issue.quiet === 1 && runsNewCode(issue, batch);
}

function runsNewCode(issue: ExistingIssue, { startedAt, release }: Batch): boolean {
  if (issue.resolved_at === null) {
    return true;
  }

  if (issue.resolved_releases !== null && release !== null) {
    return !(JSON.parse(issue.resolved_releases) as string[]).includes(release);
  }

  return startedAt === null || startedAt > issue.resolved_at;
}

// The same as IGNORE_ENDS, on the row as it was read.
function ignoreEnds(issue: ExistingIssue, count: number, now: number): boolean {
  return issue.status === "ignored" && (
    (issue.ignore_until !== null && issue.ignore_until <= now) ||
    (issue.ignore_count !== null && issue.count + count >= issue.ignore_count)
  );
}

function shouldSample(issue: ExistingIssue | undefined, opens: boolean, now: number): boolean {
  if (!issue) {
    return true;
  }

  if (opens) {
    return true;
  }

  if (issue.status === "ignored") {
    return false;
  }

  return now - issue.last_sample_at >= SAMPLE_INTERVAL_MS;
}
