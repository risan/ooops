import { runAlerts } from "./alerts";
import { handleMcp } from "./mcp";
import { handleAdmin } from "./admin";
import { authMode, handleLogin, handleLogout } from "./auth";
import { runCleanup } from "./cleanup";
import { runTrouble } from "./trouble";
import { clock, isDailyLimitError, nextMidnight, secondsUntil } from "./budget";
import { json } from "./http";
import { handleIngest, preflight } from "./ingest";
import { runJobAlerts } from "./jobs";
import { uploadSourceMap } from "./maps";

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      return handleMcp(request, env);
    }

    if (url.pathname === "/api/health") {
      return json({ ok: true });
    }

    if (url.pathname === "/api/ingest") {
      if (request.method === "OPTIONS") {
        return preflight();
      }

      return handleIngest(request, env);
    }

    if (url.pathname === "/api/source-maps") {
      const response = await uploadSourceMap(request, env).catch(failed);
      response.headers.set("Cache-Control", "private, no-store");

      return response;
    }

    if (url.pathname === "/api/auth") {
      if (request.method !== "GET") {
        return json({ error: "method not allowed" }, 405);
      }

      return json({ mode: authMode(request, env) });
    }

    if (url.pathname === "/api/login") {
      return handleLogin(request, env);
    }

    if (url.pathname === "/api/logout") {
      return handleLogout(request, env);
    }

    if (url.pathname.startsWith("/api/admin/")) {
      try {
        return await handleAdmin(request, env, url.pathname.slice("/api/admin".length));
      } catch (error) {
        return failed(error);
      }
    }

    return json({ error: "not found" }, 404);
  },

  async scheduled(controller, env, ctx): Promise<void> {
    try {
      const alerts = await runAlerts(env, controller.scheduledTime);

      if (alerts.sent > 0) {
        console.log("alerts", JSON.stringify(alerts));
      }
    } catch (error) {
      console.error("alerts failed", error);
    }

    try {
      const late = await runJobAlerts(env);

      if (late > 0) {
        console.log("late jobs", late);
      }
    } catch (error) {
      console.error("job alerts failed", error);
    }

    try {
      const problems = await runTrouble(env, controller.scheduledTime);

      if (problems.length > 0) {
        console.log("trouble", problems.join(" "));
      }
    } catch (error) {
      console.error("trouble mail failed", error);
    }

    // The cron runs every 5 minutes for alerts; cleanup stays hourly.
    if (new Date(controller.scheduledTime).getUTCMinutes() !== 0) {
      return;
    }

    const result = await runCleanup(env, controller.scheduledTime);
    console.log("cleanup", JSON.stringify(result));
  },
} satisfies ExportedHandler<Env>;

function failed(error: unknown): Response {
  if (isDailyLimitError(error)) {
    const now = clock.now();
    const retryAfter = secondsUntil(nextMidnight(now), now);

    return json({ error: "D1 daily limit reached", retry_after: retryAfter }, 429, { "Retry-After": String(retryAfter) });
  }

  console.error("request failed", error);

  return json({ error: "internal error" }, 500);
}
