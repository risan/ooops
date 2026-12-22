import { checkMapAsset, publishableAsset, validateMap } from "../../dashboard/map-validation.js";
import { clock, dailyWriteBudget, dayOf, intVar, memory } from "./budget";
import { json, readLimitedBody } from "./http";

const MAX_BYTES = 1_500_000;
const STORAGE_LIMIT = 32 * 1024 * 1024;
const PRIVATE = { "Cache-Control": "private, no-store" };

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

export async function sourceMap(request: Request, env: Env) {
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

  const { project_id: id, release, asset, map } = body ?? {};

  if (!Number.isSafeInteger(id) || id <= 0 || typeof release !== "string" || !release || release.length > 200 ||
      !publishableAsset(asset)) {
    return json({ error: "invalid project, release or asset" }, 400);
  }

  const db = env.DB;
  const lookup = db.prepare(
    "SELECT payload FROM source_maps JOIN projects ON projects.id = project_id WHERE project_id = ? AND release = ? AND asset = ?",
  ).bind(id, release, asset);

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
  const project = await db.prepare("SELECT id FROM projects WHERE id = ?").bind(id).run();

  if (!project.results.length) {
    return json({ error: "unknown project" }, 404);
  }

  if (memory.storageFullUntil > now || project.meta.size_after + bytes >= intVar(env.STORAGE_SOFT_BYTES, 400_000_000)) {
    return json({ error: "storage reserved for ingest" }, 429);
  }

  // The insert and its accounting share one transaction. changes() skips
  // the counter if another publisher won the key or exhausted the budget.
  const today = dayOf(now);
  const limit = Math.floor(dailyWriteBudget(env) * 0.8);
  const [result] = await db.batch([
    db.prepare(
      `INSERT OR IGNORE INTO source_maps (project_id, release, asset, created_at, bytes, payload)
       SELECT id, ?2, ?3, ?4, ?5, ?6 FROM projects WHERE id = ?1
         AND (SELECT COALESCE(SUM(bytes), 0) + ?5 <= ?7 AND count(*) < 512 FROM source_maps)
         AND (SELECT COALESCE(SUM(rows_written), 0) + 2 <= ?8 FROM usage_daily WHERE day = ?9)`,
    ).bind(id, release, asset, now, bytes, payload, STORAGE_LIMIT, limit, today),
    db.prepare(
      `INSERT INTO usage_daily (day, project_id, rows_written)
       SELECT ?, 0, 2 WHERE changes() = 1
       ON CONFLICT (day, project_id) DO UPDATE SET rows_written = rows_written + 2`,
    ).bind(today),
  ]);

  if (!result!.meta.changes) {
    const row = await lookup.first<{ payload: string }>();

    if (row) {
      return existing(row.payload);
    }

    return json({ error: "map quota reached or project removed" }, 429);
  }

  return json({ ok: true }, 200, PRIVATE);
}
