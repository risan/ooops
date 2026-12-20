// End-to-end smoke test against a running `cf dev` or live instance.
//
//   SNAG_URL           default http://localhost:8787
//   SNAG_PASSWORD      the ADMIN_PASSWORD (or use SNAG_PASSWORD_FILE)
//   SNAG_PASSWORD_FILE path to a file containing ADMIN_PASSWORD
//
// It logs in, creates a project, sends an error with the built client
// (npm run build -w client), and reads the issue back through the admin API.
import { readFileSync } from "node:fs";
import { Client } from "../client/dist/index.js";

const base = (process.env.SNAG_URL ?? "http://localhost:8787").replace(/\/$/, "");
const password =
  process.env.SNAG_PASSWORD ??
  (process.env.SNAG_PASSWORD_FILE ? readFileSync(process.env.SNAG_PASSWORD_FILE, "utf8").trim() : "");

if (!password) {
  console.error("Set SNAG_PASSWORD or SNAG_PASSWORD_FILE to the ADMIN_PASSWORD");
  process.exit(2);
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

  const response = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json().catch(() => null);

  if (!response.ok) {
    throw new Error(`${method} ${path} -> ${response.status} ${JSON.stringify(data)}`);
  }

  return { response, data };
}

function check(condition, message) {
  if (!condition) {
    throw new Error(`check failed: ${message}`);
  }

  console.log(`ok - ${message}`);
}

async function main() {
  const page = await fetch(`${base}/`);
  const csp = page.headers.get("Content-Security-Policy") ?? "";
  check(page.status === 200 && (page.headers.get("Content-Type") ?? "").includes("text/html"), "dashboard is served");
  check(csp.includes("default-src 'self'") && csp.includes("frame-ancestors 'none'"), "dashboard has the CSP header");
  check(page.headers.get("X-Content-Type-Options") === "nosniff", "dashboard has X-Content-Type-Options");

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

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
