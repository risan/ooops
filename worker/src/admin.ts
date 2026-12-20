import { hasSession, sameOrigin } from "./auth";
import { json } from "./http";

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export async function handleAdmin(request: Request, env: Env, path: string): Promise<Response> {
  if (!(await hasSession(request, env))) {
    return json({ error: "unauthorized" }, 401);
  }

  if (MUTATING.has(request.method) && !sameOrigin(request)) {
    return json({ error: "forbidden" }, 403);
  }

  if (path === "/me" && request.method === "GET") {
    return json({ ok: true });
  }

  return json({ error: "not found" }, 404);
}
