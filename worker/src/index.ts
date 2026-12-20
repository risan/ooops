import { handleAdmin } from "./admin";
import { handleLogin, handleLogout } from "./auth";
import { json } from "./http";
import { handleIngest, preflight } from "./ingest";

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      return json({ ok: true });
    }

    if (url.pathname === "/api/ingest") {
      if (request.method === "OPTIONS") {
        return preflight();
      }

      return handleIngest(request, env);
    }

    if (url.pathname === "/api/login") {
      return handleLogin(request, env);
    }

    if (url.pathname === "/api/logout") {
      return handleLogout(request);
    }

    if (url.pathname.startsWith("/api/admin/")) {
      return handleAdmin(request, env, url.pathname.slice("/api/admin".length));
    }

    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;
