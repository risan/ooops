import { checkMapAsset, publishableAsset, validateMap } from "../../dashboard/map-validation.js";
import { clock, dailyWriteBudget, dayOf, intVar, memory } from "./budget";
import { json, readLimitedBody } from "./http";
import { type Uploader, findUploader } from "./token";

const MAX_BYTES = 1_500_000;
const STORAGE_LIMIT = 32 * 1024 * 1024;
const MAX_FILES = 1500;
// Cleanup always keeps a project's newest release, so one release may not take
// the store from all projects.
const RELEASE_BYTES = 6 * 1024 * 1024;
const RELEASE_FILES = 300;
const PRIVATE = { "Cache-Control": "private, no-store" };
// An upload token's hash is part of each query, so a token that is rotated or
// revoked during an upload no longer finds its project.
const PROJECT = "projects.id = ?1 AND (?2 IS NULL OR projects.upload_token_hash = ?2)";

// Accept only mapping metadata. In particular, never persist sourcesContent
// or any extension fields from the publisher.
function metadata(value: unknown, asset: string): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const { version, sources, names, mappings, file, sourceRoot } = value as Record<string, unknown>;

  try {
    validateMap(value, { upload: true });
    checkMapAsset(value, asset);
  } catch {
    return null;
  }

  return JSON.stringify({ version, sources, names, mappings, file, sourceRoot });
}

function unauthorized(): Response {
  return json({ error: "unauthorized" }, 401);
}

// The public endpoint for builds: the token can only add maps to its project.
export async function uploadSourceMap(request: Request, env: Env): Promise<Response> {
  if (request.method !== "PUT") {
    return json({ error: "method not allowed" }, 405, { Allow: "PUT" });
  }

  const uploader = await findUploader(request, env.DB);

  if (!uploader) {
    return unauthorized();
  }

  return sourceMap(request, env, uploader);
}

export async function sourceMap(request: Request, env: Env, uploader?: Uploader): Promise<Response> {
  const uploading = request.method === "PUT";
  const text = await readLimitedBody(request, uploading ? MAX_BYTES + 8192 : 8192);

  if (text === null) {
    return json({ error: "map request too large" }, 413);
  }

  let body;

  try {
    body = JSON.parse(text);
  } catch {
    return json({ error: "invalid json" }, 400);
  }

  const { project_id: requestedId, release, asset, map } = body ?? {};
  const id = uploader ? uploader.projectId : requestedId;
  const tokenHash = uploader?.tokenHash ?? null;

  if (!Number.isSafeInteger(id) || id <= 0 || typeof release !== "string" || !release || release.length > 200 ||
      !publishableAsset(asset)) {
    return json({ error: "invalid project, release or asset" }, 400);
  }

  const db = env.DB;
  const lookup = db.prepare(
    `SELECT payload FROM source_maps JOIN projects ON projects.id = project_id WHERE ${PROJECT} AND release = ?3 AND asset = ?4`,
  ).bind(id, tokenHash, release, asset);

  if (!uploading) {
    const row = await lookup.first<{ payload: string }>();

    return json({ map: row?.payload ?? null }, 200, PRIVATE);
  }

  const payload = metadata(map, asset);

  if (!payload) {
    return json({ error: "invalid source map" }, 400);
  }

  const bytes = new TextEncoder().encode(payload).length;

  if (bytes > MAX_BYTES) {
    return json({ error: "map too large" }, 413);
  }

  function existing(stored: string) {
    if (stored !== payload) {
      return json({ error: "a different map already exists for this release and asset" }, 409);
    }

    return json({ ok: true }, 200, PRIVATE);
  }

  const previous = await lookup.first<{ payload: string }>();

  if (previous) {
    return existing(previous.payload);
  }

  const now = clock.now();
  const projectLookup = db.prepare(`SELECT id FROM projects WHERE ${PROJECT}`).bind(id, tokenHash);
  const project = await projectLookup.run();

  if (!project.results.length) {
    return uploader ? unauthorized() : json({ error: "unknown project" }, 404);
  }

  if (memory.storageFullUntil > now || project.meta.size_after + bytes >= intVar(env.STORAGE_SOFT_BYTES, 400_000_000)) {
    return json({ error: "storage reserved for ingest" }, 429);
  }

  // The insert and its accounting share one transaction. changes() skips
  // the counter if another publisher won the key or exhausted the budget.
  const today = dayOf(now);
  const limit = Math.floor(dailyWriteBudget(env) * 0.8);
  const countWrite = db.prepare(
    `INSERT INTO usage_daily (day, project_id, rows_written)
     SELECT ?, 0, 2 WHERE changes() = 1
     ON CONFLICT (day, project_id) DO UPDATE SET rows_written = rows_written + 2`,
  ).bind(today);
  const [result] = await db.batch([
    db.prepare(
      `INSERT OR IGNORE INTO source_maps (project_id, release, asset, created_at, bytes, payload)
       SELECT id, ?3, ?4, ?5, ?6, ?7 FROM projects WHERE ${PROJECT}
         AND (SELECT COALESCE(SUM(bytes), 0) + ?6 <= ?8 AND count(*) < ?9 FROM source_maps)
         AND (SELECT COALESCE(SUM(rows_written), 0) + 2 <= ?10 FROM usage_daily WHERE day = ?11)
         AND (SELECT COALESCE(SUM(bytes), 0) + ?6 <= ?12 AND count(*) < ?13 FROM source_maps WHERE project_id = ?1 AND release = ?3)`,
    ).bind(id, tokenHash, release, asset, now, bytes, payload, STORAGE_LIMIT, MAX_FILES, limit, today, RELEASE_BYTES, RELEASE_FILES),
    countWrite,
  ]);

  if (!result!.meta.changes) {
    const row = await lookup.first<{ payload: string }>();

    if (row) {
      return existing(row.payload);
    }

    if (uploader && !(await projectLookup.first())) {
      return unauthorized();
    }

    // Only when the full store is the one reason: the next hourly cleanup makes room, so that the builds of a
    // busy day do not all wait for the daily one.
    await db.batch([
      db.prepare(
        `UPDATE cleanup_state SET backlog = backlog + 1 WHERE id = 1 AND backlog % 2 = 0
           AND EXISTS (SELECT 1 FROM projects WHERE ${PROJECT})
           AND (SELECT COALESCE(SUM(bytes), 0) + ?3 > ?4 OR count(*) >= ?5 FROM source_maps)
           AND (SELECT COALESCE(SUM(rows_written), 0) + 2 <= ?6 FROM usage_daily WHERE day = ?7)
           AND (SELECT COALESCE(SUM(bytes), 0) + ?3 <= ?8 AND count(*) < ?9 FROM source_maps WHERE project_id = ?1 AND release = ?10)`,
      ).bind(id, tokenHash, bytes, STORAGE_LIMIT, MAX_FILES, limit, today, RELEASE_BYTES, RELEASE_FILES, release),
      countWrite,
    ]);

    return json({ error: "map quota reached or project removed" }, 429);
  }

  return json({ ok: true }, 200, PRIVATE);
}
