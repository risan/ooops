import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// The stand-ins are shell scripts, which Windows does not run.
const options = { skip: process.platform === "win32" };

// Runs a copy of a script with stand-ins for all that it starts. Each command
// is logged with | between its arguments. "smoke" and "dns" are lists: each run
// or request takes the next answer, and the last one repeats.
async function start(t, script, { args = [], npm = 0, npx = 0, listing = "[]", version = "v1", smoke = "0", dns = "yes", settings, temporary = tmpdir() }) {
  const root = await mkdtemp(join(tmpdir(), "ooops-scripts-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(["scripts", "worker", "bin"].map((name) => mkdir(join(root, name))));
  await copyFile(new URL(`../../../scripts/${script}`, import.meta.url), join(root, "scripts", script));
  await writeFile(join(root, "instance.mjs"), `
    export const databaseId = "test";
    export const accountId = "account";
    export const hostname = "errors.example.com";
    export const workerName = "tracker";
  `);
  await writeFile(join(root, "worker/.dev.vars.example"), "AUTH_MODE=password\nADMIN_PASSWORD=public\n");

  if (settings) {
    await writeFile(join(root, "worker/.dev.vars"), settings);
  }

  await writeFile(join(root, "scripts/smoke.mjs"), `
    import { appendFileSync, readFileSync } from "node:fs";
    const codes = "${smoke}".split(" ");
    const earlier = readFileSync(process.env.LOG, "utf8").split("smoke|").length - 1;
    appendFileSync(process.env.LOG, "smoke|" + process.env.SNAG_URL + "\\n");
    console.log("result " + (earlier + 1));
    process.exitCode = Number(codes[Math.min(earlier, codes.length - 1)]);
  `);
  const log = (name) => `#!/bin/sh\n{ printf ${name}; printf '|%s' "$@"; echo; } >> "$LOG"\n`;
  const lines = `{"type":"session"}\n${JSON.stringify({ type: "deploy", version_id: version })}`;
  const record = `if [ "$2" = deploy ]; then echo '${lines}' > "$WRANGLER_OUTPUT_FILE_PATH"; fi\n`;
  await writeFile(join(root, "bin/npm"), `${log("npm")}${record}exit ${npm}\n`, { mode: 0o755 });
  await writeFile(join(root, "bin/npx"), `${log("npx")}echo '${listing}'\necho broken >&2\nexit ${npx}\n`, { mode: 0o755 });
  // Nothing reaches the network, and no wait takes time.
  await writeFile(join(root, "network.mjs"), `
    import { appendFileSync } from "node:fs";
    const list = "${dns}".split(" ");
    const bodies = {
      yes: { Status: 0, Answer: [{ type: 1 }] },
      no: { Status: 3 },
      other: { Status: 0, Answer: [{ type: 5 }] },
      failed: { Status: 2 },
    };
    let time = 0;
    Date.now = () => time;
    globalThis.setTimeout = (callback, wait) => {
      setImmediate(() => {
        time += wait;

        if (wait !== 5000) {
          appendFileSync(process.env.LOG, "wait|" + wait + "\\n");
        }

        callback();
      });
    };
    globalThis.fetch = async (url) => {
      const answer = list.length > 1 ? list.shift() : list[0];
      appendFileSync(process.env.LOG, new URL(url).hostname + "|" + answer + "\\n");

      if (answer === "blocked") {
        throw new TypeError("fetch failed");
      }

      return answer === "page" ? new Response("<html>") : Response.json(bodies[answer]);
    };
  `);
  // Only the stand-ins are on the PATH, so that no real command can run.
  const env = {
    LOG: join(root, "log"),
    PATH: join(root, "bin"),
    TMPDIR: temporary,
    NODE_OPTIONS: `--import=${pathToFileURL(join(root, "network.mjs"))}`,
  };
  await writeFile(env.LOG, "");
  const result = spawnSync(process.execPath, [join(root, "scripts", script), ...args], { env, encoding: "utf8" });

  return { ...result, root, ran: (await readFile(env.LOG, "utf8")).split("\n").filter(Boolean) };
}

const MIGRATE = "npm|run|migrate|--|--local";
const LIST = "npx|cf|d1|migrations|list|test|--local";

test("try starts the server when all tables are there", options, async (t) => {
  const { status, ran, root } = await start(t, "try.mjs", {});
  assert.equal(status, 0);
  assert.deepEqual(ran, [MIGRATE, LIST, "npm|run|dev"]);
  assert.match(await readFile(join(root, "worker/.dev.vars"), "utf8"), /^AUTH_MODE=password\nADMIN_PASSWORD=[0-9a-f]{24}\n$/);
  assert.equal((await stat(join(root, "worker/.dev.vars"))).mode & 0o777, 0o600);
});

test("try keeps the settings that are there", options, async (t) => {
  const { status, root } = await start(t, "try.mjs", { settings: "mine" });
  assert.equal(status, 0);
  assert.equal(await readFile(join(root, "worker/.dev.vars"), "utf8"), "mine");
});

test("try does not start the server with missing tables", options, async (t) => {
  const { status, stderr, ran } = await start(t, "try.mjs", { listing: '[{"Name":"0001_init.sql"}]' });
  assert.equal(status, 1);
  assert.match(stderr, /not ready/);
  assert.deepEqual(ran, [MIGRATE, LIST]);
});

test("try shows the error of a failed check", options, async (t) => {
  const { status, stderr, ran } = await start(t, "try.mjs", { npx: 1 });
  assert.equal(status, 1);
  assert.match(stderr, /Could not check the tables.\nbroken/);
  assert.deepEqual(ran, [MIGRATE, LIST]);
});

test("try stops after a failed migration", options, async (t) => {
  const { status, ran } = await start(t, "try.mjs", { npm: 3 });
  assert.equal(status, 3);
  assert.deepEqual(ran, [MIGRATE]);
});

const DEPLOY = "npm|run|deploy|--";
const SMOKE = "smoke|https://errors.example.com";
const CLOUDFLARE = "cloudflare-dns.com";
const GOOGLE = "dns.google";
const FOUND = `${CLOUDFLARE}|yes`;
const SPREAD = "wait|30000";

test("go-live deploys and checks the address from the settings", options, async (t) => {
  const { status, stdout, ran } = await start(t, "go-live.mjs", { args: ["--profile", "me"] });
  assert.equal(status, 0);
  assert.match(stdout, /is online, and it asks for a login/);
  assert.deepEqual(ran, [`${DEPLOY}|--profile|me`, FOUND, SPREAD, SMOKE]);
});

test("go-live refuses other options of the deploy", options, async (t) => {
  const { status, ran } = await start(t, "go-live.mjs", { args: ["--dry-run"] });
  assert.equal(status, 1);
  assert.deepEqual(ran, []);
});

test("go-live fails when the deploy made no version, as after a no", options, async (t) => {
  const { status, stdout, stderr } = await start(t, "go-live.mjs", { version: null });
  assert.equal(status, 1);
  assert.match(stderr, /The deploy did not finish/);
  assert.doesNotMatch(stdout, /is online/);
});

test("go-live checks the address also after a failed deploy, and still fails", options, async (t) => {
  const { status, stdout, stderr, ran } = await start(t, "go-live.mjs", { npm: 1 });
  assert.equal(status, 1);
  assert.match(stderr, /The deploy did not finish/);
  assert.doesNotMatch(stdout, /is online/);
  assert.deepEqual(ran, [DEPLOY, FOUND, SPREAD, SMOKE]);
});

test("go-live --check does not deploy, and does not say that a deploy worked", options, async (t) => {
  const { status, stdout, ran } = await start(t, "go-live.mjs", { args: ["--check"] });
  assert.equal(status, 0);
  assert.match(stdout, /does not tell if your last deploy worked/);
  assert.deepEqual(ran, [FOUND, SMOKE]);
});

test("go-live stops at once for an open dashboard, and names the Worker", options, async (t) => {
  const { status, stderr, ran } = await start(t, "go-live.mjs", { npm: 1, smoke: "4 3" });
  assert.equal(status, 1);
  assert.match(stderr, /DANGER[^]*delete the Worker "tracker"[^]*account account/);
  assert.deepEqual(ran, [DEPLOY, FOUND, SPREAD, SMOKE, SMOKE]);
});

test("go-live does not repeat a wrong setting, and never says to delete then", options, async (t) => {
  const { status, stderr, ran } = await start(t, "go-live.mjs", { smoke: "1" });
  assert.equal(status, 1);
  assert.match(stderr, /The last line of the check shows what is wrong/);
  assert.doesNotMatch(stderr, /delete/);
  assert.deepEqual(ran, [DEPLOY, FOUND, SPREAD, SMOKE]);
});

test("go-live passes when the errors of a new Worker stop", options, async (t) => {
  const { status, stdout, ran } = await start(t, "go-live.mjs", { smoke: "4 4 0" });
  assert.equal(status, 0);
  assert.doesNotMatch(stdout, /result [12]/);
  assert.deepEqual(ran, [DEPLOY, FOUND, SPREAD, SMOKE, SMOKE, SMOKE]);
});

test("go-live gives up after two minutes of errors", options, async (t) => {
  const { status, stderr, ran } = await start(t, "go-live.mjs", { smoke: "4" });
  assert.equal(status, 1);
  assert.match(stderr, /up to\n30 minutes/);
  assert.doesNotMatch(stderr, /delete/);
  assert.deepEqual(ran, [DEPLOY, FOUND, SPREAD, ...Array(19).fill(SMOKE)]);
});

test("go-live still checks the address when it cannot prove the deploy", options, async (t) => {
  const { status, stderr, ran } = await start(t, "go-live.mjs", { temporary: "/missing" });
  assert.equal(status, 1);
  assert.match(stderr, /No proof of a deploy/);
  assert.equal(ran.at(-1), SMOKE);
});

test("go-live does not open a new address before it exists", options, async (t) => {
  const { status, ran } = await start(t, "go-live.mjs", { dns: "no no other failed yes" });
  assert.equal(status, 0);
  assert.deepEqual(ran, [DEPLOY, `${CLOUDFLARE}|no`, `${GOOGLE}|no`, `${CLOUDFLARE}|other`, `${GOOGLE}|failed`, FOUND, SPREAD, SMOKE]);
});

test("go-live --check waits only for an address that did not exist a moment ago", options, async (t) => {
  const old = await start(t, "go-live.mjs", { args: ["--check"] });
  assert.deepEqual(old.ran, [FOUND, SMOKE]);
  const late = await start(t, "go-live.mjs", { args: ["--check"], dns: "no failed yes" });
  assert.deepEqual(late.ran, [`${CLOUDFLARE}|no`, `${GOOGLE}|failed`, FOUND, SPREAD, SMOKE]);
  const disagree = await start(t, "go-live.mjs", { args: ["--check"], dns: "no yes" });
  assert.deepEqual(disagree.ran, [`${CLOUDFLARE}|no`, `${GOOGLE}|yes`, SPREAD, SMOKE]);
  const unknown = await start(t, "go-live.mjs", { args: ["--check"], dns: "failed blocked yes" });
  assert.deepEqual(unknown.ran, [`${CLOUDFLARE}|failed`, `${GOOGLE}|blocked`, FOUND, SMOKE]);
});

test("go-live believes the second DNS service when the first does not know the address", options, async (t) => {
  for (const answer of ["blocked", "failed", "page", "no"]) {
    const { status, ran } = await start(t, "go-live.mjs", { dns: `${answer} yes` });
    assert.equal(status, 0);
    assert.deepEqual(ran, [DEPLOY, `${CLOUDFLARE}|${answer}`, `${GOOGLE}|yes`, SPREAD, SMOKE]);
  }
});

test("go-live never opens an address that no DNS service confirms", options, async (t) => {
  for (const [dns, message] of [["no", /does not exist yet/], ["blocked", /this network blocks/]]) {
    const { status, stderr, ran } = await start(t, "go-live.mjs", { dns });
    assert.equal(status, 1);
    assert.match(stderr, message);
    assert.ok(!ran.includes(SMOKE));
  }
});

// Runs the real check against answers from `site`, a function of path and method.
async function check(t, site) {
  const root = await mkdtemp(join(tmpdir(), "ooops-smoke-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scripts"));
  await copyFile(new URL("../../../scripts/smoke.mjs", import.meta.url), join(root, "scripts/smoke.mjs"));
  await writeFile(join(root, "instance.mjs"), 'export const accessTeam = "team.example.com";\nexport const mcpAud = "";');
  await writeFile(join(root, "network.mjs"), `
    const login = () => new Response(null, { status: 302, headers: { Location: "https://team.example.com/cdn-cgi/access/login/x" } });
    const cors = { "Access-Control-Allow-Origin": "*" };
    const correct = {
      "GET /api/health": () => Response.json({ ok: true }),
      "OPTIONS /api/health": () => Response.json({ ok: true }),
      "OPTIONS /api/ingest": () => new Response(null, { status: 204, headers: cors }),
      "POST /api/ingest": () => Response.json({ error: "unknown key" }, { status: 401, headers: cors }),
      "PUT /api/source-maps": () => Response.json({ error: "unauthorized" }, { status: 401 }),
    };
    const site = ${site};
    globalThis.fetch = async (url, { method = "GET" }) => {
      const { pathname } = new URL(url);

      return site(pathname, method) ?? (correct[method + " " + pathname] ?? login)();
    };
  `);
  const env = { SNAG_URL: "https://errors.example.com", NODE_OPTIONS: `--import=${pathToFileURL(join(root, "network.mjs"))}` };

  return spawnSync(process.execPath, [join(root, "scripts/smoke.mjs")], { env, encoding: "utf8" });
}

test("the check passes for a locked dashboard with its public paths", async (t) => {
  const { status, stderr } = await check(t, () => undefined);
  assert.equal(status, 0, stderr);
});

test("the check has its own code only for the open dashboard itself", async (t) => {
  const page = await check(t, (path) => path === "/" ? new Response("<title>Ooops!</title>") : undefined);
  assert.equal(page.status, 3);
  const other = await check(t, (path) => path === "/" ? new Response("<title>Another app</title>") : undefined);
  assert.equal(other.status, 1);
  const api = await check(t, (path) => path === "/api/auth" ? Response.json({ mode: "access" }) : undefined);
  assert.equal(api.status, 1);
  assert.match(api.stderr, /\/api\/auth requires Cloudflare Access \(200\)/);
});

test("the check has its own code for server errors, no answer and a broken answer", async (t) => {
  const broken = await check(t, (path, method) => method === "PUT"
    ? new Response(new ReadableStream({ start: (stream) => stream.error(new TypeError("terminated")) }), { status: 401 })
    : undefined);
  assert.equal(broken.status, 4);
  const error = await check(t, (path, method) => method === "OPTIONS" ? new Response("", { status: 500 }) : undefined);
  assert.equal(error.status, 4);
  const silent = await check(t, () => { throw new TypeError("fetch failed"); });
  assert.equal(silent.status, 4);
});

test("brief shows only the fields that setup needs, and fails without a list", () => {
  const run = (input) => spawnSync(process.execPath, [fileURLToPath(new URL("../../../scripts/brief.mjs", import.meta.url))], { input, encoding: "utf8" });
  const { status, stdout } = run(JSON.stringify([
    { id: "1", type: "saml", config: { client_secret: "hidden" } },
    { id: "2", domain: "a.example.com", destinations: [{ type: "public", uri: "*.example.com", secret: "hidden" }] },
  ]));
  assert.equal(status, 0);
  assert.equal(stdout, '{"id":"1","type":"saml"}\n{"id":"2","domain":"a.example.com","addresses":["*.example.com"]}\n2 in this list\n');
  assert.equal(run("[]").status, 0);
  assert.equal(run("").status, 1);
  assert.equal(run('{"error":{}}').status, 1);
});
