import { sourceMap } from "./maps";
import { diagnostics } from "./context";
import { hasSession, sameOrigin } from "./auth";
import {
  DAY_MS,
  clock,
  dailyWriteBudget,
  dayOf,
  forgetProject,
  intVar,
  nextMidnight,
  recordSystemWrites,
  rowsWrittenBy,
  secondsUntil,
  systemWrites,
  writeRoom,
} from "./budget";
import { deleteIssues, markBacklog } from "./cleanup";
import { LATEST_CLIENT, clientView } from "./client-version";
import { json } from "./http";
import { deleteJob, listJobs } from "./jobs";
import { hashToken, newUploadToken, randomHex } from "./token";

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const STATUSES = new Set(["open", "resolved", "ignored"]);
const LEVELS = new Set(["error", "warning", "info"]);
const FIX_REF = /^(?:[a-f0-9]{7,40}|[A-Za-z0-9_-]+\/(?!\.{1,2}[#@])[A-Za-z0-9_.-]+(?:#[1-9]\d{0,9}|@[a-f0-9]{7,40}))$/;
const MAX_FIX_REF = 200;
const MAX_IGNORE_DAYS = 365;
const MAX_IGNORE_EVENTS = 1_000_000;
// A build uploads its maps minutes before it is live. Its release is the next one
// then: a wrong email is better than an error that nobody hears about.
const DEPLOY_MS = 10 * 60_000;
const SORTS = new Set(["last_seen", "count", "visits"]);
const MAX_NAME = 100;
const MAX_CAP = 1_000_000;
const MAX_ALERT_ENVIRONMENTS = 10;
const MAX_ENVIRONMENT = 200;
const CAP_FIELDS = ["daily_item_cap", "daily_new_issue_cap", "max_issues"] as const;
const DEFAULT_PAGE = 50;
// The names that the list offers for a filter: environments and releases.
const MAX_FILTER_NAMES = 20;
const MAX_PAGE = 100;
const DAILY_DAYS = 30;
const DELETE_MAX_ROWS = 5000;
// The row and its two UNIQUE index entries (name, public_key).
const PROJECT_ROW_ROWS = 3;
const BAD_NAME = `name must be 1 to ${MAX_NAME} characters`;
const BAD_ADDRESS = "address must be a host such as shop.example.com";
const NAME_TAKEN = "a project with this name exists";
const NO_RELEASES = "this needs a release: set one in the client first";
const TOKEN_CHANGES = ["create_upload_token", "rotate_upload_token", "revoke_upload_token"];

// The newest release at the moment of "resolved in the next release".
// Whether "resolved in the next release" is possible, by the same rule as KNOWN_RELEASES.
function hasReleases(now: string): string {
  return `(p.releases != '[]' OR EXISTS (SELECT 1 FROM source_maps m WHERE m.project_id = p.id AND m.created_at <= ${now} - ${DEPLOY_MS})) AS has_releases`;
}

const RESOLVED_AFTER = "CASE WHEN status = 'resolved' THEN json_extract(resolved_releases, '$[0]') END AS resolved_after";

type Body = Record<string, unknown>;

export async function handleAdmin(request: Request, env: Env, path: string): Promise<Response> {
  if (!(await hasSession(request, env))) {
    return json({ error: "unauthorized" }, 401);
  }

  if (MUTATING.has(request.method) && !sameOrigin(request)) {
    return json({ error: "forbidden" }, 403);
  }

  const method = request.method;

  if (path === "/source-maps" && (method === "POST" || method === "PUT")) {
    return sourceMap(request, env);
  }

  if (path === "/me" && method === "GET") {
    return json({ ok: true });
  }

  if (path === "/analytics" && method === "GET") {
    return getAnalytics(env, new URL(request.url).searchParams);
  }

  if (path === "/usage" && method === "GET") {
    return getUsage(env);
  }

  if (path === "/projects") {
    if (method === "GET") {
      return listProjects(env);
    }

    if (method === "POST") {
      return createProject(env, await readBody(request));
    }
  }

  if (path === "/jobs") {
    if (method === "GET") {
      return listJobs(env);
    }

    if (method === "DELETE") {
      return deleteJob(env, new URL(request.url).searchParams);
    }
  }

  if (path === "/issues") {
    if (method === "GET") {
      return listIssues(env, new URL(request.url).searchParams);
    }

    if (method === "PATCH") {
      return updateIssues(env, await readBody(request));
    }
  }

  const match = /^\/(projects|issues)\/(\d{1,15})$/.exec(path);

  if (match) {
    const id = Number(match[2]);

    if (match[1] === "projects") {
      if (method === "PATCH") {
        return updateProject(env, id, await readBody(request));
      }

      if (method === "DELETE") {
        return deleteProject(env, id);
      }
    }

    if (match[1] === "issues") {
      if (method === "GET") {
        return getIssue(env, id);
      }

      if (method === "PATCH") {
        return updateIssue(env, id, await readBody(request));
      }

      if (method === "DELETE") {
        return deleteIssue(env, id);
      }
    }
  }

  return json({ error: "not found" }, 404);
}

async function readBody(request: Request): Promise<Body | null> {
  try {
    const body = await request.json();

    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return null;
    }

    return body as Body;
  } catch {
    return null;
  }
}

function isCap(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_CAP;
}

function newPublicKey(): string {
  return randomHex(16);
}

// Never the token hash itself: responses only say whether there is one.
const PROJECT_COLUMNS = `id, name, address, public_key, daily_item_cap, daily_new_issue_cap, max_issues, created_at, alert_environments,
  upload_token_hash IS NOT NULL AS has_upload_token`;

function projectView(row: unknown) {
  const project = row as Record<string, unknown>;

  return {
    ...project,
    alert_environments: JSON.parse(String(project.alert_environments)),
    has_upload_token: project.has_upload_token === 1,
  };
}

export async function listProjects(env: Env): Promise<Response> {
  const now = clock.now();
  const today = dayOf(now);
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.name, p.address, p.public_key, p.daily_item_cap, p.daily_new_issue_cap, p.max_issues, p.created_at, p.alert_environments,
       p.upload_token_hash IS NOT NULL AS has_upload_token,
       COALESCE(u.items, 0) AS today_items, COALESCE(u.dropped, 0) AS today_dropped,
       COALESCE(u.rows_written, 0) AS today_rows_written, c.client, ${hasReleases("?3")}
     FROM projects p LEFT JOIN usage_daily u ON u.day = ?1 AND u.project_id = p.id
       LEFT JOIN (SELECT project_id, MAX(client) AS client FROM usage_daily WHERE day >= ?2 GROUP BY project_id) c ON c.project_id = p.id
     ORDER BY p.name`,
  )
    // The same days as the cleanup keeps, which can be late.
    .bind(today, today - intVar(env.RETENTION_DAYS, 30) + 1, now)
    .all();

  return json({
    projects: results.map((project) => ({ ...projectView(project), ...clientView(project.client), has_releases: project.has_releases === 1 })),
    latest_client: LATEST_CLIENT,
  });
}

function projectName(value: unknown): string | null {
  const name = typeof value === "string" ? value.trim() : "";

  return name === "" || name.length > MAX_NAME ? null : name;
}

// The host of a website. A pasted link counts too, and '' means no website.
function siteAddress(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const text = value.trim();

  if (text === "") {
    return "";
  }

  const isLink = /^https?:\/\/[^/]/i.test(text);

  // Else the scheme of ftp://example.com would become the host.
  if (!isLink && !/^[^\s/?#@:\\]+(:\d+)?([/?#]|$)/.test(text)) {
    return null;
  }

  try {
    const { host, hostname } = new URL(isLink ? text : `https://${text}`);
    const isHost = hostname.length <= 253 && hostname.split(".").every((label) => /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/.test(label));

    return isHost ? host : null;
  } catch {
    return null;
  }
}

function nameTaken(error: unknown): boolean {
  return String(error).includes("UNIQUE constraint failed: projects.name");
}

export async function createProject(env: Env, body: Body | null): Promise<Response> {
  const name = projectName(body?.name);
  const address = body?.address === undefined ? "" : siteAddress(body.address);

  if (name === null) {
    return json({ error: BAD_NAME }, 400);
  }

  if (address === null) {
    return json({ error: BAD_ADDRESS }, 400);
  }

  const caps: Record<string, number> = { daily_item_cap: 5000, daily_new_issue_cap: 200, max_issues: 2000 };

  for (const field of CAP_FIELDS) {
    if (body?.[field] === undefined) {
      continue;
    }

    if (!isCap(body[field])) {
      return json({ error: `${field} must be an integer from 1 to ${MAX_CAP}` }, 400);
    }

    caps[field] = body[field];
  }

  const now = clock.now();

  try {
    // One transaction: a project whose key nobody has seen must not stay.
    const [result] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO projects (name, address, public_key, daily_item_cap, daily_new_issue_cap, max_issues, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING ${PROJECT_COLUMNS}`,
      ).bind(name, address, newPublicKey(), caps.daily_item_cap, caps.daily_new_issue_cap, caps.max_issues, now),
      // One more row, which keeps the last ID.
      systemWrites(env.DB, now, PROJECT_ROW_ROWS + 1),
    ]);

    return json(projectView(result!.results[0]), 201);
  } catch (error) {
    if (nameTaken(error)) {
      return json({ error: NAME_TAKEN }, 409);
    }

    throw error;
  }
}

// Without commas, because the dashboard shows the names as one text.
function environmentNames(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((name) => typeof name === "string")) {
    return null;
  }

  const names = [...new Set(value.map((name) => name.trim()))];

  return names.length <= MAX_ALERT_ENVIRONMENTS && names.every((name) => name !== "" && name.length <= MAX_ENVIRONMENT && !/[,\r\n]/.test(name)) ? names : null;
}

async function updateProject(env: Env, id: number, body: Body | null): Promise<Response> {
  if (!body) {
    return json({ error: "bad body" }, 400);
  }

  const sets: string[] = [];
  const values: unknown[] = [];

  for (const field of CAP_FIELDS) {
    if (body[field] === undefined) {
      continue;
    }

    if (!isCap(body[field])) {
      return json({ error: `${field} must be an integer from 1 to ${MAX_CAP}` }, 400);
    }

    sets.push(`${field} = ?`);
    values.push(body[field]);
  }

  if (body.name !== undefined) {
    const name = projectName(body.name);

    if (name === null) {
      return json({ error: BAD_NAME }, 400);
    }

    sets.push("name = ?");
    values.push(name);
  }

  if (body.address !== undefined) {
    const address = siteAddress(body.address);

    if (address === null) {
      return json({ error: BAD_ADDRESS }, 400);
    }

    sets.push("address = ?");
    values.push(address);
  }

  if (body.alert_environments !== undefined) {
    const names = environmentNames(body.alert_environments);

    if (!names) {
      return json({ error: `alert_environments must be up to ${MAX_ALERT_ENVIRONMENTS} names of 1 to ${MAX_ENVIRONMENT} characters without a comma` }, 400);
    }

    sets.push("alert_environments = ?");
    values.push(JSON.stringify(names));
  }

  if (body.rotate_key === true) {
    sets.push("public_key = ?");
    values.push(newPublicKey());
  }

  if (TOKEN_CHANGES.filter((change) => body[change] === true).length > 1) {
    return json({ error: "create, rotate or revoke the upload token, one at a time" }, 400);
  }

  // Creating must not replace a token that another tab made in the meantime.
  const creating = body.create_upload_token === true;
  let uploadToken: string | undefined;

  if (creating || body.rotate_upload_token === true) {
    uploadToken = newUploadToken();
    sets.push("upload_token_hash = ?");
    values.push(await hashToken(uploadToken));
  }

  if (body.revoke_upload_token === true) {
    sets.push("upload_token_hash = NULL");
  }

  if (sets.length === 0) {
    return json({ error: "nothing to change" }, 400);
  }

  const now = clock.now();
  // The project row and this usage row, and the index entry of a new key or name.
  const rows = 2 + Number(body.rotate_key === true) + Number(body.name !== undefined);
  // One transaction: when the accounting fails, the old key and token must
  // stay valid, because nobody has seen the new ones.
  const changes = env.DB.batch([
    env.DB.prepare(
      `UPDATE projects SET ${sets.join(", ")} WHERE id = ? ${creating ? "AND upload_token_hash IS NULL" : ""} RETURNING ${PROJECT_COLUMNS}`,
    ).bind(...values, id),
    env.DB.prepare(
      `INSERT INTO usage_daily (day, project_id, rows_written)
       SELECT ?1, 0, ?2 WHERE changes() = 1
       ON CONFLICT (day, project_id) DO UPDATE SET rows_written = rows_written + excluded.rows_written`,
    ).bind(dayOf(now), rows),
  ]);
  let result: D1Result | undefined;

  try {
    [result] = await changes;
  } catch (error) {
    if (nameTaken(error)) {
      return json({ error: NAME_TAKEN }, 409);
    }

    throw error;
  }

  if (result!.results.length === 0) {
    if (creating && (await env.DB.prepare("SELECT id FROM projects WHERE id = ?").bind(id).first())) {
      return json({ error: "this project already has an upload token; rotate it to replace it" }, 409);
    }

    return json({ error: "not found" }, 404);
  }

  forgetProject(id);

  // The only time the token itself leaves the Worker.
  return json({ ...projectView(result!.results[0]), upload_token: uploadToken }, 200, { "Cache-Control": "private, no-store" });
}

// The project row goes first so its key stops working at once. Its issues
// then go in bounded chunks; the dashboard repeats the call until done, and
// the cleanup cron sweeps anything left behind. Each call writes at most
// DELETE_MAX_ROWS rows and never past the daily write budget.
async function deleteProject(env: Env, id: number): Promise<Response> {
  const db = env.DB;
  const now = clock.now();
  const bound = await writeRoom(env, now, DELETE_MAX_ROWS);
  // One row is kept for setting the cleanup backlog flag.
  const room = bound.room - 1;
  const jobs = (await db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE project_id = ?").bind(id).first<number>("n"))!;
  const retryLater = () => json({ done: false, retry_after: secondsUntil(nextMidnight(now), now) });

  // Not enough room even for the project row and its jobs: nothing is deleted.
  if (room < PROJECT_ROW_ROWS + jobs) {
    const retryAfter = secondsUntil(nextMidnight(now), now);

    return json({ error: "daily write budget used up; nothing deleted", retry_after: retryAfter }, 429, {
      "Retry-After": String(retryAfter),
    });
  }

  const removed = await db.batch([
    db.prepare("DELETE FROM projects WHERE id = ?").bind(id),
    db.prepare("DELETE FROM jobs WHERE project_id = ?").bind(id),
  ]);
  forgetProject(id);
  let written = rowsWrittenBy(removed);
  const result = await deleteIssues(db, "i.project_id = ?1", id, room - written);
  written += result.written;

  // The project row is gone, so the hourly cleanup can finish the rest.
  if (!result.finished) {
    written += await markBacklog(db);
  }

  await recordSystemWrites(db, now, written);

  if (result.finished) {
    return json({ done: true });
  }

  if (result.outOfRoom && bound.budgetBound) {
    return retryLater();
  }

  return json({ done: false });
}

function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function intParam(params: URLSearchParams, name: string, fallback: number): number | null {
  const raw = params.get(name);

  if (raw === null || raw === "") {
    return fallback;
  }

  if (!/^\d{1,9}$/.test(raw)) {
    return null;
  }

  return Number(raw);
}

// The list reads the project's issues through the UNIQUE (project_id,
// fingerprint) index prefix and sorts without an index: an index on
// last_seen or count would cost a row written on every ingest upsert.
export async function listIssues(env: Env, params: URLSearchParams): Promise<Response> {
  const projectId = params.get("project_id") ?? "";

  if (projectId !== "all" && !/^[1-9]\d{0,14}$/.test(projectId)) {
    return json({ error: "project_id must be an id or all" }, 400);
  }

  const where = ["p.id = i.project_id"];
  const values: unknown[] = [];

  if (projectId !== "all") {
    where.push("i.project_id = ?");
    values.push(Number(projectId));
  }

  const status = params.get("status") || "";
  const level = params.get("level");
  const query = params.get("q") ?? "";
  const bots = params.get("bots") || "all";

  if (bots === "hide") {
    where.push("traffic != 1");
  } else if (bots === "only") {
    where.push("traffic = 1");
  } else if (bots !== "all") {
    return json({ error: "bad bot filter" }, 400);
  }

  if (params.get("regressions") === "1") {
    where.push("regressed_at IS NOT NULL");
  }

  const release = params.get("release");

  if (release) {
    where.push("(first_release = ? OR last_release = ?)");
    values.push(release, release);
  }

  const environment = params.get("environment");

  if (environment) {
    where.push("EXISTS (SELECT 1 FROM json_each(i.environments) WHERE value = ?)");
    values.push(environment);
  }

  const sort = params.get("sort") ?? "last_seen";
  const limit = intParam(params, "limit", DEFAULT_PAGE);
  const offset = intParam(params, "offset", 0);

  if (status && !STATUSES.has(status)) {
    return json({ error: "bad status" }, 400);
  }

  if (level !== null && level !== "") {
    if (!LEVELS.has(level)) {
      return json({ error: "bad level" }, 400);
    }

    where.push("level = ?");
    values.push(level);
  }

  if (query !== "") {
    const pattern = `%${escapeLike(query.slice(0, 200))}%`;
    where.push("(message LIKE ? ESCAPE '\\' OR type LIKE ? ESCAPE '\\')");
    values.push(pattern, pattern);
  }

  if (!SORTS.has(sort)) {
    return json({ error: "sort must be last_seen, count or visits" }, 400);
  }

  if (limit === null || limit < 1 || limit > MAX_PAGE) {
    return json({ error: `limit must be 1 to ${MAX_PAGE}` }, 400);
  }

  if (offset === null) {
    return json({ error: "bad offset" }, 400);
  }

  // Count all tabs in the same scan, before applying status and pagination.
  const from = `FROM issues i JOIN projects p ON ${where.join(" AND ")}`;
  // For the names in the filters, so without the filters themselves.
  const names = `FROM issues i JOIN projects p ON p.id = i.project_id${projectId === "all" ? "" : " AND i.project_id = ?"}`;
  const nameValues = projectId === "all" ? [] : [Number(projectId)];
  const [rows, summary, environments, releases] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `SELECT i.id, project_id, p.name AS project_name, fingerprint, level, type, message, status,
         count, first_seen, last_seen, last_release, first_release, traffic, regressed_at, grown_at, fix_ref, environments,
         ignore_until, ignore_count, visits, visits_since, ${RESOLVED_AFTER}
       ${from} ${status ? "WHERE status = ?" : ""} ORDER BY ${sort} DESC, i.id DESC LIMIT ? OFFSET ?`,
    ).bind(...values, ...(status ? [status] : []), limit, offset),
    env.DB.prepare(`SELECT status, COUNT(*) AS n ${from} GROUP BY status`).bind(...values),
    env.DB.prepare(
      `SELECT value AS name ${names}, json_each(i.environments)
       GROUP BY value ORDER BY COUNT(*) DESC, value LIMIT ${MAX_FILTER_NAMES}`,
    ).bind(...nameValues),
    // Newest first: a release is as new as the last time an issue shows it.
    env.DB.prepare(
      `SELECT value AS name ${names}, json_each(json_array(i.first_release, i.last_release))
       WHERE value IS NOT NULL
       GROUP BY value ORDER BY MAX(CASE key WHEN 0 THEN i.first_seen ELSE i.last_seen END) DESC, value LIMIT ${MAX_FILTER_NAMES}`,
    ).bind(...nameValues),
  ]);
  const counts: Record<string, number> = { open: 0, resolved: 0, ignored: 0 };

  for (const row of summary!.results) {
    counts[String(row.status)] = Number(row.n);
  }

  const total = status ? counts[status] : Object.values(counts).reduce((sum, n) => sum + n, 0);

  return json({
    issues: rows!.results.map((issue) => ({ ...issue, environments: JSON.parse(String(issue.environments)) })),
    total,
    counts,
    environments: environments!.results.map((row) => row.name),
    releases: releases!.results.map((row) => row.name),
  });
}

export async function getIssue(env: Env, id: number): Promise<Response> {
  const now = clock.now();
  const today = dayOf(now);
  const [issue, samples, daily] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(`SELECT i.*, p.name AS project_name, ${RESOLVED_AFTER}, ${hasReleases("?2")} FROM issues i JOIN projects p ON p.id = i.project_id WHERE i.id = ?1`).bind(id, now),
    env.DB.prepare("SELECT slot, ts, release, environment, data FROM samples WHERE issue_id = ? ORDER BY ts DESC").bind(id),
    env.DB.prepare("SELECT day, count FROM issue_daily WHERE issue_id = ? AND day > ? AND day <= ? ORDER BY day").bind(
      id,
      today - DAILY_DAYS,
      today,
    ),
  ]);

  if (issue!.results.length === 0) {
    return json({ error: "not found" }, 404);
  }

  const { alert: _mark, resolved_releases: _releases, ...details } = issue!.results[0]!;

  return json({
    issue: { ...details, has_releases: details.has_releases === 1, environments: JSON.parse(String(details.environments)) },
    samples: samples!.results.map((sample) => {
      const data = parseSample(sample.data);

      return { ...sample, data, ...diagnostics(data) };
    }),
    daily: daily!.results,
    today,
  });
}

function parseSample(data: unknown): unknown {
  try {
    return JSON.parse(String(data));
  } catch {
    return null;
  }
}

type StatusChange = { status: string; days: number | null; events: number | null; nextRelease: boolean };

function limitField(body: Body, field: string, max: number): number | null | undefined {
  const value = body[field];

  if (value === undefined) {
    return null;
  }

  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max ? value : undefined;
}

function parseStatus(body: Body | null): StatusChange | string {
  const status = body?.status;

  if (!body || typeof status !== "string" || !STATUSES.has(status)) {
    return "status must be open, resolved or ignored";
  }

  if (body.fix_ref !== undefined) {
    return "change the status or the fix, not both";
  }

  const days = limitField(body, "ignore_days", MAX_IGNORE_DAYS);
  const events = limitField(body, "ignore_events", MAX_IGNORE_EVENTS);

  if (days === undefined) {
    return `ignore_days must be an integer from 1 to ${MAX_IGNORE_DAYS}`;
  }

  if (events === undefined) {
    return `ignore_events must be an integer from 1 to ${MAX_IGNORE_EVENTS}`;
  }

  if (status !== "ignored" && (days !== null || events !== null)) {
    return "ignore_days and ignore_events need the status ignored";
  }

  if (body.next_release !== undefined && (body.next_release !== true || status !== "resolved")) {
    return "next_release must be true, and needs the status resolved";
  }

  return { status, days, events, nextRelease: body.next_release === true };
}

// The releases of each project, with the newest first: as old as their first map
// or their first event.
const KNOWN_RELEASES = `SELECT project_id, json_group_array(name ORDER BY at DESC, name) AS names FROM (
  SELECT project_id, name, MIN(at) AS at FROM (
    SELECT p.id AS project_id, r.value ->> 0 AS name, r.value ->> 1 AS at FROM projects p, json_each(p.releases) r
    UNION ALL
    SELECT project_id, release, MIN(created_at) FROM source_maps GROUP BY project_id, release HAVING MIN(created_at) <= ?7
  ) WHERE ?6 = 1 AND project_id IN (SELECT project_id FROM issues WHERE id IN (SELECT value FROM json_each(?3))) GROUP BY project_id, name
) GROUP BY project_id`;

// A repeated resolve keeps the first time and the first releases: a page opened in
// between runs the code that was live then, so its error is a real return.
const REPEATED = "(status = 'resolved' AND (resolved_releases IS NOT NULL) = ?6)";

type ChangedIssue = {
  id: number;
  status: string;
  count: number;
  visits: number | null;
  visits_since: number | null;
  ignore_until: number | null;
  ignore_count: number | null;
  resolved_after: string | null;
};

// null when the next release is asked for and a project has no release, because
// then every one would be the next. In that case no issue changes.
async function changeStatus(env: Env, ids: number[], { status, days, events, nextRelease }: StatusChange): Promise<ChangedIssue[] | null> {
  const now = clock.now();
  const list = JSON.stringify(ids);
  // One transaction, so that no event comes between the list of releases and the change.
  const [found, result] = await env.DB.batch<ChangedIssue>([
    env.DB.prepare("SELECT id FROM issues WHERE id IN (SELECT value FROM json_each(?)) LIMIT 1").bind(list),
    env.DB.prepare(
      `WITH known AS MATERIALIZED (${KNOWN_RELEASES})
       UPDATE issues SET status = ?1,
         resolved_at = CASE WHEN ?1 != 'resolved' THEN NULL WHEN ${REPEATED} THEN resolved_at ELSE ?2 END,
         resolved_releases = CASE WHEN ?6 = 0 THEN NULL WHEN ${REPEATED} THEN resolved_releases
           ELSE (SELECT names FROM known WHERE known.project_id = issues.project_id) END,
         alert = CASE WHEN ?1 = 'open' THEN alert END,
         ignore_until = ?4,
         ignore_count = count + ?5
       WHERE id IN (SELECT value FROM json_each(?3)) AND (?6 = 0 OR NOT EXISTS (
         SELECT 1 FROM issues i WHERE i.id IN (SELECT value FROM json_each(?3)) AND i.project_id NOT IN (SELECT project_id FROM known)))
       RETURNING id, status, count, visits, visits_since, ignore_until, ignore_count, ${RESOLVED_AFTER}`,
    ).bind(status, now, list, days === null ? null : now + days * DAY_MS, events, Number(nextRelease), now - DEPLOY_MS),
  ]);

  if (nextRelease && result!.results.length === 0 && found!.results.length > 0) {
    return null;
  }

  await recordSystemWrites(env.DB, now, rowsWrittenBy([result!]));

  return result!.results;
}

async function updateIssues(env: Env, body: Body | null): Promise<Response> {
  const ids = body?.ids;

  if (
    !Array.isArray(ids) || ids.length === 0 || ids.length > MAX_PAGE ||
    !ids.every((id) => Number.isSafeInteger(id) && id > 0)
  ) {
    return json({ error: `ids must be 1 to ${MAX_PAGE} issue ids` }, 400);
  }

  const change = parseStatus(body);

  if (typeof change === "string") {
    return json({ error: change }, 400);
  }

  const changed = await changeStatus(env, ids, change);

  if (!changed) {
    return json({ error: NO_RELEASES }, 409);
  }

  return json({ ok: true, changed: changed.length });
}

export async function updateIssue(env: Env, id: number, body: Body | null): Promise<Response> {
  if (body?.fix_ref !== undefined) {
    return updateFix(env, id, body);
  }

  const change = parseStatus(body);

  if (typeof change === "string") {
    return json({ error: change }, 400);
  }

  const changed = await changeStatus(env, [id], change);

  if (!changed) {
    return json({ error: NO_RELEASES }, 409);
  }

  const [issue] = changed;

  return issue ? json({ ok: true, ...issue }) : json({ error: "not found" }, 404);
}

// null removes the fix.
async function updateFix(env: Env, id: number, { fix_ref: fix, ...rest }: Body): Promise<Response> {
  if (Object.keys(rest).length > 0) {
    return json({ error: "change the status or the fix, not both" }, 400);
  }

  if (fix !== null && (typeof fix !== "string" || fix.length > MAX_FIX_REF || !FIX_REF.test(fix))) {
    return json({ error: "Use a commit SHA, owner/repo#123 or owner/repo@sha" }, 400);
  }

  const now = clock.now();
  const result = await env.DB.prepare("UPDATE issues SET fix_ref = ? WHERE id = ?").bind(fix, id).run();

  if (result.meta.changes === 0) {
    return json({ error: "not found" }, 404);
  }

  await recordSystemWrites(env.DB, now, rowsWrittenBy([result]));

  return json({ ok: true });
}

async function deleteIssue(env: Env, id: number): Promise<Response> {
  const now = clock.now();
  const results = await env.DB.batch([
    env.DB.prepare("UPDATE projects SET issue_count = MAX(0, issue_count - 1) WHERE id = (SELECT project_id FROM issues WHERE id = ?)").bind(id),
    env.DB.prepare("DELETE FROM samples WHERE issue_id = ?").bind(id),
    env.DB.prepare("DELETE FROM issue_daily WHERE issue_id = ?").bind(id),
    env.DB.prepare("DELETE FROM issues WHERE id = ?").bind(id),
  ]);

  if (results[3]!.meta.changes === 0) {
    return json({ error: "not found" }, 404);
  }

  await recordSystemWrites(env.DB, now, rowsWrittenBy(results));

  return json({ ok: true });
}

async function getUsage(env: Env): Promise<Response> {
  const day = dayOf(clock.now());
  const budget = dailyWriteBudget(env);
  const [totals, projects] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `SELECT COALESCE(SUM(rows_written), 0) AS rows_written,
         COALESCE(SUM(CASE WHEN project_id = 0 THEN rows_written END), 0) AS system_rows_written
       FROM usage_daily WHERE day = ?`,
    ).bind(day),
    env.DB.prepare(
      `SELECT p.id, p.name, COALESCE(u.items, 0) AS items, p.daily_item_cap,
         COALESCE(u.dropped, 0) AS dropped, COALESCE(u.rows_written, 0) AS rows_written
       FROM projects p LEFT JOIN usage_daily u ON u.day = ? AND u.project_id = p.id
       ORDER BY p.name`,
    ).bind(day),
  ]);

  return json({
    day,
    budget,
    counts_only_at: Math.floor(budget * 0.8),
    ...totals!.results[0],
    projects: projects!.results,
  });
}

async function getAnalytics(env: Env, params: URLSearchParams): Promise<Response> {
  const days = params.get("days") ?? "30";
  const projectId = params.get("project_id");

  if (days !== "7" && days !== "30") {
    return json({ error: "days must be 7 or 30" }, 400);
  }

  if (projectId !== null && !/^[1-9]\d{0,14}$/.test(projectId)) {
    return json({ error: "bad project_id" }, 400);
  }

  const today = dayOf(clock.now());
  const start = today - Number(days) + 1;
  const filter = projectId === null ? "" : "AND i.project_id = ?3";
  const values = projectId === null ? [start, today] : [start, today, Number(projectId)];
  // Start with existing projects and issues, then probe each issue's primary-key
  // day range. CROSS JOIN keeps SQLite from scanning all historical daily rows.
  // Deleted projects and their pending cleanup rows are excluded.
  const from = `FROM projects p CROSS JOIN issues i ON i.project_id = p.id
    CROSS JOIN issue_daily d ON d.issue_id = i.id AND d.day >= ?1 AND d.day <= ?2
    WHERE 1 = 1 ${filter}`;
  const [daily, ranked] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(`SELECT d.day, i.level, SUM(d.count) AS count ${from} GROUP BY d.day, i.level`).bind(...values),
    env.DB.prepare(`WITH active AS (
      SELECT i.id, i.project_id, p.name AS project_name, i.message, i.type, i.level, i.status,
        i.first_seen, SUM(d.count) AS events ${from} GROUP BY i.id
    ) SELECT *, SUM(events) OVER () AS total_events, COUNT(*) OVER () AS active_issues,
      SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) OVER () AS open_issues,
      SUM(CASE WHEN first_seen >= ?1 * 86400000 AND first_seen < (?2 + 1) * 86400000 THEN 1 ELSE 0 END)
        OVER () AS new_issues
    FROM active ORDER BY events DESC, id DESC LIMIT 10`).bind(...values),
  ]);
  const series = Array.from({ length: Number(days) }, (_, index) => ({ day: start + index, count: 0 }));
  const levels: Record<string, number> = { error: 0, warning: 0, info: 0 };

  for (const row of daily!.results) {
    const count = Number(row.count);
    series[Number(row.day) - start]!.count += count;
    const level = String(row.level);
    levels[level] = (levels[level] ?? 0) + count;
  }

  const totals = ranked!.results[0];

  return json({
    today,
    days: Number(days),
    project_id: projectId === null ? null : Number(projectId),
    totals: {
      events: Number(totals?.total_events ?? 0),
      active_issues: Number(totals?.active_issues ?? 0),
      open_issues: Number(totals?.open_issues ?? 0),
      new_issues: Number(totals?.new_issues ?? 0),
    },
    daily: series,
    levels,
    top_issues: ranked!.results.map((row) => ({
      id: row.id,
      project_id: row.project_id,
      project_name: row.project_name,
      message: row.message,
      type: row.type,
      level: row.level,
      status: row.status,
      events: Number(row.events),
    })),
  });
}
