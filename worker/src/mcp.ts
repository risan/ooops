import { serve } from "../../mcp/server.mjs";
import { MAP_BUDGET } from "../../mcp/samples.mjs";
import { createProject, getIssue, listIssues, updateIssue } from "./admin";
import { verifyAccess } from "./auth";
import { ORIGIN, json, readLimitedBody } from "./http";

async function dispatch(request: Request, env: Env): Promise<Response> {
  const origin = request.headers.get("Origin");
  const site = request.headers.get("Sec-Fetch-Site");

  if (new URL(request.url).origin !== ORIGIN || (origin !== null && origin !== ORIGIN) || (site !== null && site !== "same-origin")) {
    return json({ error: "forbidden" }, 403);
  }

  if (request.method !== "POST") {
    return json({ error: "method not allowed" }, 405, { Allow: "POST" });
  }

  const access = env.ACCESS_MCP_AUD === env.ACCESS_AUD
    ? "unconfigured"
    : await verifyAccess(request, env, env.ACCESS_MCP_AUD);

  if (access !== "ok") {
    return json({ error: "access unavailable" }, access === "unconfigured" ? 503 : 401);
  }

  if (request.headers.get("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    return json({ error: "expected application/json" }, 415);
  }

  let body: unknown;

  try {
    const text = await readLimitedBody(request, 64 * 1024);

    if (text === null) {
      return json({ error: "body too large" }, 413);
    }

    body = JSON.parse(text);
  } catch {
    return json({ error: "invalid JSON" }, 400);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "expected one JSON-RPC message" }, 400);
  }

  return serve(request, body, {
    projects: async () => json({ projects: (await env.DB.prepare("SELECT id, name, address FROM projects ORDER BY name").all()).results }),
    create: (fields: { name: string; address?: string }) => createProject(env, fields),
    list: (params: URLSearchParams) => listIssues(env, params),
    issue: (id: number) => getIssue(env, id),
    update: (id: number, changes: { status: string; ignore_days?: number; ignore_events?: number } | { fix_ref: string }) => updateIssue(env, id, changes),
    maps: async (projectId: number, keys: { release: string; asset: string }[]) => {
      const query = env.DB.prepare(
        "SELECT bytes, CASE WHEN bytes <= ? THEN payload END AS payload FROM source_maps JOIN projects ON projects.id = project_id WHERE project_id = ? AND release = ? AND asset = ?",
      );
      const rows = await env.DB.batch(keys.map(({ release, asset }) => query.bind(MAP_BUDGET, projectId, release, asset)));

      return rows.map(row => row.results[0] ?? null);
    },
  });
}

export async function handleMcp(request: Request, env: Env): Promise<Response> {
  let response: Response;

  try {
    response = await dispatch(request, env);
  } catch {
    response = json({ error: "MCP request failed" }, 500);
  }

  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("X-Content-Type-Options", "nosniff");

  return response;
}
