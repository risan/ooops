// Loopback URLs run a mutating password-mode end-to-end test.
// Public URLs run credential-free Access checks and never follow redirects.
// SNAG_URL defaults to http://localhost:8787. Only local mode reads
// SNAG_PASSWORD or SNAG_PASSWORD_FILE. Build the client for local mode.
import { readFileSync } from "node:fs";
import { accessTeam, mcpAud } from "../instance.mjs";

const target = new URL(process.env.SNAG_URL ?? "http://localhost:8787");
const local = ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);

if (target.username || target.password || target.search || target.hash || target.pathname !== "/") {
  throw new Error("SNAG_URL must be an origin without credentials, path, query, or fragment");
}

if (!local && target.protocol !== "https:") {
  throw new Error("Public smoke checks require HTTPS");
}

const base = target.origin;

// The exit codes that go-live.mjs acts on. Every other failure ends with 1.
const OPEN = 3;
const NO_ANSWER = 4;

function stop(code, message) {
  console.error(message);
  process.exit(code);
}

function noAnswer(path, error) {
  stop(NO_ANSWER, `${path} gives no answer: ${error.cause?.code ?? error.message}`);
}

async function request(path, options = {}) {
  let response;

  try {
    response = await fetch(new URL(path, base), { ...options, redirect: "manual", signal: AbortSignal.timeout(15000) });
  } catch (error) {
    noAnswer(path, error);
  }

  if (!local && response.status >= 500) {
    stop(NO_ANSWER, `${path} gives an error ${response.status}`);
  }

  return response;
}

// Returns null for an answer that is not JSON. A connection can also break here.
async function json(response) {
  try {
    return await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      noAnswer(response.url, error);
    }

    return null;
  }
}

// The Worker checks Origin on login and admin writes; a browser sends it,
// this script has to send it by hand, and the cookie too.
let cookie = "";

async function admin(method, path, body) {
  const headers = { Origin: base };

  if (cookie) {
    headers.Cookie = cookie;
  }

  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const response = await request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(`${method} ${path} -> ${response.status}`);
  }

  return { response, data };
}

function check(condition, message) {
  if (!condition) {
    throw new Error(`check failed: ${message}`);
  }

  console.log(`ok - ${message}`);
}

async function mcpSmoke() {
  const mcp = await request("/mcp", { headers: { Accept: "application/json, text/event-stream" } });
  const challenge = mcp.headers.get("WWW-Authenticate") ?? "";
  const metadata = "/.well-known/cloudflare-access-protected-resource/mcp";
  check(mcp.status === 401 && /^Bearer /i.test(challenge) && challenge.includes(`resource_metadata="${base}${metadata}"`),
    "MCP advertises its OAuth resource metadata");
  const resource = await json(await request(metadata));
  const issuer = `https://${accessTeam}`;
  check(resource?.resource === `${base}/mcp` && resource.authorization_servers?.includes(issuer),
    "MCP discovery points to the expected Access team");
  const discovery = await request(`${issuer}/.well-known/oauth-authorization-server`);
  const server = await json(discovery);
  check(discovery.ok && server?.issuer === issuer &&
    ["authorization_endpoint", "token_endpoint", "registration_endpoint"].every(key => new URL(server[key]).origin === issuer),
    "Access advertises OAuth login, token exchange and client registration");
}

async function publicSmoke() {
  for (const path of ["/", "/assets/index.js", "/api/auth", "/api/admin/me", "/api/health/", "/api/ingest/", "/api/health/child", "/api/ingest/child",
    "/api/source-maps/", "/api/source-maps/child"]) {
    const response = await request(path);

    // Only the page itself proves that the dashboard is open.
    if (path === "/" && response.ok && (await response.text().catch((error) => noAnswer(path, error))).includes("<title>Ooops!</title>")) {
      stop(OPEN, "The dashboard opens without a login");
    }

    const location = response.headers.get("Location");
    const challenge = location ? new URL(location, base) : null;
    check(
      response.status === 302 && challenge?.protocol === "https:" &&
        challenge.hostname === accessTeam &&
        challenge.pathname.startsWith("/cdn-cgi/access/login/"),
      `${path} requires Cloudflare Access (${response.status})`,
    );
  }

  if (mcpAud) {
    await mcpSmoke();
  } else {
    console.log("skipped - MCP is off in instance.mjs");
  }

  const health = await request("/api/health");
  const healthData = await json(health);
  check(health.status === 200 && healthData?.ok === true, `health is public (${health.status})`);

  const healthOptions = await request("/api/health", { method: "OPTIONS" });
  check(healthOptions.ok, `health OPTIONS bypasses Access (${healthOptions.status})`);

  const preflight = await request("/api/ingest", {
    method: "OPTIONS",
    headers: { Origin: "https://example.com", "Access-Control-Request-Method": "POST" },
  });
  check(preflight.status === 204 && preflight.headers.get("Access-Control-Allow-Origin") === "*", "ingest preflight is public with CORS");

  const ingest = await request("/api/ingest", {
    method: "POST",
    headers: { "Content-Type": "text/plain", Origin: "https://example.com" },
    body: "{}",
  });
  const ingestData = await json(ingest);
  check(ingest.status === 401 && ingestData?.error === "unknown key", "no-key ingest reaches Worker and is rejected");
  check(ingest.headers.get("Access-Control-Allow-Origin") === "*", "ingest rejection has CORS");

  const upload = await request("/api/source-maps", {
    method: "PUT",
    headers: { "Content-Type": "application/json", Origin: "https://example.com" },
    body: "{}",
  });
  const uploadData = await json(upload);
  check(upload.status === 401 && uploadData?.error === "unauthorized", "map upload without a token reaches Worker and is rejected");
  check(upload.headers.get("Access-Control-Allow-Origin") === null, "map upload has no CORS");
  console.log("public Access smoke test passed (no credentials or project writes)");
}

async function localSmoke() {
  const password = process.env.SNAG_PASSWORD ||
    (process.env.SNAG_PASSWORD_FILE ? readFileSync(process.env.SNAG_PASSWORD_FILE, "utf8").trim() : "");

  if (!password) {
    throw new Error("Set SNAG_PASSWORD or SNAG_PASSWORD_FILE for local password mode");
  }

  const { Client } = await import("../client/dist/index.js");
  const auth = await request("/api/auth");
  const authData = await auth.json();
  check(auth.ok && authData.mode === "password", "local Worker uses password mode");

  const page = await request("/");
  const csp = page.headers.get("Content-Security-Policy") ?? "";
  check(page.status === 200 && (page.headers.get("Content-Type") ?? "").includes("text/html"), "dashboard is served");
  check(csp.includes("default-src 'self'") && csp.includes("frame-ancestors 'none'"), "dashboard has the CSP header");
  check(page.headers.get("X-Content-Type-Options") === "nosniff", "dashboard has X-Content-Type-Options");
  const cacheControl = (page.headers.get("Cache-Control") ?? "").split(",").map((directive) => directive.trim().toLowerCase());
  check(["private", "no-cache", "no-transform"].every((directive) => cacheControl.includes(directive)), "dashboard disables shared caching and automatic beacon injection");

  const login = await admin("POST", "/api/login", { password });
  cookie = (login.response.headers.get("Set-Cookie") ?? "").split(";")[0];
  check(cookie.startsWith("snag_session="), "login sets the session cookie");

  const { data: project } = await admin("POST", "/api/admin/projects", { name: `smoke-${Date.now()}` });
  check(/^[0-9a-f]{32}$/.test(project.public_key), `project ${project.name} created`);

  const client = new Client({
    endpoint: `${base}/api/ingest`,
    key: project.public_key,
    release: "smoke-1",
    environment: "local",
    captureUnhandled: false,
  });

  function failCheckout() {
    throw new TypeError("smoke test: cart 1234 is undefined");
  }

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      failCheckout();
    } catch (error) {
      client.captureException(error, { tags: { step: "checkout" } });
    }
  }

  client.captureMessage("smoke test message", "warning");
  await client.flush();
  client.close();

  const { data: list } = await admin("GET", `/api/admin/issues?project_id=${project.id}&sort=count`);
  check(list.total === 2, "two issues stored");
  const issue = list.issues[0];
  check(issue.type === "TypeError" && issue.count === 3 && issue.last_release === "smoke-1", "the error was grouped with a count of 3");

  const { data: detail } = await admin("GET", `/api/admin/issues/${issue.id}`);
  check(detail.samples.length === 1 && detail.samples[0].data.tags.step === "checkout", "one sample with its tags");
  check(String(detail.samples[0].data.stack).includes("failCheckout"), "the sample has the stack");
  check(detail.daily.length === 1 && detail.daily[0].count === 3, "today's daily count is 3");

  const { data: usage } = await admin("GET", "/api/admin/usage");
  const row = usage.projects.find((entry) => entry.id === project.id);
  check(row.items === 2 && usage.rows_written > 0, "usage shows the items and rows written");

  const deleted = await admin("DELETE", `/api/admin/projects/${project.id}`);
  check(deleted.data.done === true, "smoke project deleted");

  console.log("smoke test passed");
}

(local ? localSmoke() : publicSmoke()).catch((error) => {
  console.error(error.message);
  process.exit(1);
});
