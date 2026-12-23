import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

// The stand-ins are shell scripts, which Windows does not run.
const options = { skip: process.platform === "win32" };

// Runs a copy of a script with stand-ins for all that it starts. Each command
// is logged with | between its arguments. "smoke" and "dns" are lists: each run
// or request takes the next answer, and the last one repeats.
async function start(t, script, { args = [], npm = 0, npx = 0, listing = "[]", smoke = "0", dns = "yes", settings }) {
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
  await writeFile(join(root, "bin/npm"), `${log("npm")}exit ${npm}\n`, { mode: 0o755 });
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
    globalThis.setTimeout = (callback) => setImmediate(callback);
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

test("go-live deploys and checks the address from the settings", options, async (t) => {
  const { status, stdout, ran } = await start(t, "go-live.mjs", { args: ["--profile", "me"] });
  assert.equal(status, 0);
  assert.match(stdout, /is online, and it asks for a login/);
  assert.deepEqual(ran, [`${DEPLOY}|--profile|me`, FOUND, SMOKE]);
});

test("go-live refuses other options of the deploy", options, async (t) => {
  const { status, ran } = await start(t, "go-live.mjs", { args: ["--dry-run"] });
  assert.equal(status, 1);
  assert.deepEqual(ran, []);
});

test("go-live checks the address also after a failed deploy, and still fails", options, async (t) => {
  const { status, stdout, stderr, ran } = await start(t, "go-live.mjs", { npm: 1 });
  assert.equal(status, 1);
  assert.match(stderr, /The deploy failed/);
  assert.doesNotMatch(stdout, /is online/);
  assert.deepEqual(ran, [DEPLOY, FOUND, SMOKE]);
});

test("go-live --check does not deploy, and does not say that a deploy worked", options, async (t) => {
  const { status, stdout, ran } = await start(t, "go-live.mjs", { args: ["--check"] });
  assert.equal(status, 0);
  assert.match(stdout, /does not tell if your last deploy worked/);
  assert.deepEqual(ran, [FOUND, SMOKE]);
});

test("go-live stops at once for an open dashboard, and names the Worker", options, async (t) => {
  const { status, stderr, ran } = await start(t, "go-live.mjs", { smoke: "1 3" });
  assert.equal(status, 1);
  assert.match(stderr, /DANGER[^]*delete the Worker "tracker"[^]*account account/);
  assert.deepEqual(ran, [DEPLOY, FOUND, SMOKE, SMOKE]);
});

test("go-live repeats a check that fails, and never says to delete then", options, async (t) => {
  const { status, stdout, stderr, ran } = await start(t, "go-live.mjs", { smoke: "1" });
  assert.equal(status, 1);
  assert.match(stderr, /up to 30 minutes/);
  assert.doesNotMatch(stderr, /delete/);
  assert.match(stdout, /result 15/);
  assert.deepEqual(ran, [DEPLOY, FOUND, ...Array(15).fill(SMOKE)]);
});

test("go-live passes when the errors of a new Worker stop", options, async (t) => {
  const { status, stdout, ran } = await start(t, "go-live.mjs", { smoke: "1 1 0" });
  assert.equal(status, 0);
  assert.doesNotMatch(stdout, /result [12]/);
  assert.deepEqual(ran, [DEPLOY, FOUND, SMOKE, SMOKE, SMOKE]);
});

test("go-live does not open a new address before it exists", options, async (t) => {
  const { status, ran } = await start(t, "go-live.mjs", { dns: "no other yes" });
  assert.equal(status, 0);
  assert.deepEqual(ran, [DEPLOY, `${CLOUDFLARE}|no`, `${CLOUDFLARE}|other`, FOUND, SMOKE]);
});

test("go-live fails without a check when the address stays missing", options, async (t) => {
  const { status, stderr, ran } = await start(t, "go-live.mjs", { dns: "no" });
  assert.equal(status, 1);
  assert.match(stderr, /does not exist yet/);
  assert.deepEqual(ran, [DEPLOY, ...Array(15).fill(`${CLOUDFLARE}|no`)]);
});

test("go-live asks a second service when the first gives no clear answer", options, async (t) => {
  for (const answer of ["blocked", "failed", "page"]) {
    const { status, ran } = await start(t, "go-live.mjs", { dns: `${answer} yes` });
    assert.equal(status, 0);
    assert.deepEqual(ran, [DEPLOY, `${CLOUDFLARE}|${answer}`, `${GOOGLE}|yes`, SMOKE]);
  }
});

test("go-live opens the address only at the end when both services are blocked", options, async (t) => {
  const { status, ran } = await start(t, "go-live.mjs", { dns: "blocked" });
  assert.equal(status, 0);
  assert.equal(ran.length, 1 + 15 * 2 + 1);
  assert.equal(ran.at(-1), SMOKE);
});
