import { type CachedProject, clock, dayOf, estimateWrites, memory, type WritePlan } from "./budget";
import { json } from "./http";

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
const PROJECT_CACHE_MS = 60_000;
const PROJECT_CACHE_SIZE = 100;
const CLAMP_MS = 86_400_000;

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
  firstTs: number;
  lastTs: number;
  sample: string | null;
};

type Batch = {
  release: string | null;
  environment: string | null;
  items: Item[];
};

type ExistingIssue = {
  fingerprint: string;
  status: string;
  sample_seq: number;
  last_sample_at: number;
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

  const text = await readLimitedBody(request);

  if (text === null) {
    return reply({ error: "body too large" }, 413);
  }

  const now = clock.now();
  const batch = parseBatch(text, now);

  if (typeof batch === "string") {
    return reply({ error: batch }, 400);
  }

  const project = await findProject(env.DB, key, now);

  if (!project) {
    return reply({ error: "unknown key" }, 401);
  }

  return writeBatch(env, project, batch, now);
}

async function readLimitedBody(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("Content-Length") ?? "0");

  if (declared > MAX_BODY_BYTES) {
    return null;
  }

  if (!request.body) {
    return "";
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    total += value.byteLength;

    if (total > MAX_BODY_BYTES) {
      await reader.cancel();

      return null;
    }

    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(bytes);
}

function optionalLabel(value: unknown): string | null {
  if (typeof value !== "string" || value === "") {
    return null;
  }

  return value.slice(0, MAX_LABEL);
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
    firstTs: Math.min(firstTs, lastTs),
    lastTs: Math.max(firstTs, lastTs),
    sample: sampleJson(value.sample),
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

  const { items, release, environment } = body as Record<string, unknown>;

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

    seen.count += parsed.count;
    seen.firstTs = Math.min(seen.firstTs, parsed.firstTs);
    seen.lastTs = Math.max(seen.lastTs, parsed.lastTs);
    seen.sample = seen.sample ?? parsed.sample;
  }

  return {
    release: optionalLabel(release),
    environment: optionalLabel(environment),
    items: [...merged.values()],
  };
}

async function findProject(db: D1Database, key: string, now: number): Promise<CachedProject | null> {
  const cached = memory.projects.get(key);

  if (cached && cached.expires > now) {
    return cached.project;
  }

  const project = await db
    .prepare("SELECT id, daily_item_cap, daily_new_issue_cap, max_issues FROM projects WHERE public_key = ?")
    .bind(key)
    .first<CachedProject>();

  memory.projects.delete(key);

  if (memory.projects.size >= PROJECT_CACHE_SIZE) {
    const oldest = memory.projects.keys().next().value;

    if (oldest !== undefined) {
      memory.projects.delete(oldest);
    }
  }

  memory.projects.set(key, { project, expires: now + PROJECT_CACHE_MS });

  return project;
}

const ISSUE_UPSERT = `INSERT INTO issues (project_id, fingerprint, level, type, message, count, first_seen, last_seen, last_release, sample_seq, last_sample_at)
VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, CASE WHEN ?10 = 1 THEN ?11 ELSE 0 END)
ON CONFLICT (project_id, fingerprint) DO UPDATE SET
  count = count + excluded.count,
  last_seen = MAX(last_seen, excluded.last_seen),
  last_release = COALESCE(excluded.last_release, last_release),
  status = CASE WHEN status = 'resolved' THEN 'open' ELSE status END,
  sample_seq = sample_seq + ?10,
  last_sample_at = CASE WHEN ?10 = 1 THEN ?11 ELSE last_sample_at END`;

// INSERT ... SELECT needs the WHERE clause for SQLite to parse the upsert.
const SAMPLE_UPSERT = `INSERT INTO samples (issue_id, slot, ts, release, environment, data)
SELECT id, ?1, ?2, ?3, ?4, ?5 FROM issues WHERE project_id = ?6 AND fingerprint = ?7
ON CONFLICT (issue_id, slot) DO UPDATE SET
  ts = excluded.ts, release = excluded.release, environment = excluded.environment, data = excluded.data`;

const DAILY_UPSERT = `INSERT INTO issue_daily (issue_id, day, count)
SELECT id, ?1, ?2 FROM issues WHERE project_id = ?3 AND fingerprint = ?4
ON CONFLICT (issue_id, day) DO UPDATE SET count = count + excluded.count`;

const USAGE_UPSERT = `INSERT INTO usage_daily (day, project_id, rows_written, items, dropped)
VALUES (?1, ?2, ?3, ?4, ?5)
ON CONFLICT (day, project_id) DO UPDATE SET
  rows_written = rows_written + excluded.rows_written,
  items = items + excluded.items,
  dropped = dropped + excluded.dropped`;

async function writeBatch(env: Env, project: CachedProject, batch: Batch, now: number): Promise<Response> {
  const db = env.DB;
  const today = dayOf(now);
  const fingerprints = batch.items.map((item) => item.fp);
  const placeholders = fingerprints.map((_, index) => `?${index + 2}`).join(", ");
  const existingRows = await db
    .prepare(`SELECT fingerprint, status, sample_seq, last_sample_at FROM issues WHERE project_id = ?1 AND fingerprint IN (${placeholders})`)
    .bind(project.id, ...fingerprints)
    .all<ExistingIssue>();
  const existing = new Map(existingRows.results.map((row) => [row.fingerprint, row]));

  const plan: WritePlan = { newIssues: 0, existingIssues: 0, samples: 0, dailyRows: 0 };
  const statements: D1PreparedStatement[] = [];
  let accepted = 0;

  for (const item of batch.items) {
    const issue = existing.get(item.fp);
    const takeSample = item.sample !== null && shouldSample(issue, now);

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

    statements.push(db.prepare(DAILY_UPSERT).bind(dayOf(item.lastTs), item.count, project.id, item.fp));
    plan.dailyRows += 1;
    accepted += 1;
  }

  statements.push(db.prepare(USAGE_UPSERT).bind(today, project.id, estimateWrites(plan), accepted, 0));
  await db.batch(statements);

  return reply({ accepted }, 202);
}

function shouldSample(issue: ExistingIssue | undefined, now: number): boolean {
  if (!issue) {
    return true;
  }

  if (issue.status === "ignored") {
    return false;
  }

  if (issue.status === "resolved") {
    return true;
  }

  return now - issue.last_sample_at >= SAMPLE_INTERVAL_MS;
}
