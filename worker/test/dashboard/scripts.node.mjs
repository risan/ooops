import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

// The stand-ins are shell scripts, which Windows does not run.
const options = { skip: process.platform === "win32" };

// Runs a copy of a script with stand-ins for all that it starts. Each command
// is logged with | between its arguments.
async function start(t, script, { args = [], npm = 0, npx = 0, listing = "[]", smoke = 0, dns = "yes", site = "yes" }) {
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
  await writeFile(join(root, "worker/.dev.vars.example"), "example");
  await writeFile(join(root, "scripts/smoke.mjs"), `
    import { appendFileSync } from "node:fs";
    appendFileSync(process.env.LOG, "smoke|" + process.env.SNAG_URL + "\\n");
    process.exitCode = ${smoke};
  `);
  const log = (name) => `#!/bin/sh\n{ printf ${name}; printf '|%s' "$@"; echo; } >> "$LOG"\n`;
  await writeFile(join(root, "bin/npm"), `${log("npm")}exit ${npm}\n`, { mode: 0o755 });
  await writeFile(join(root, "bin/npx"), `${log("npx")}echo '${listing}'\necho broken >&2\nexit ${npx}\n`, { mode: 0o755 });
  // Answers each request from these lists, and repeats the last answer. Nothing
  // reaches the network, and no wait takes time.
  await writeFile(join(root, "network.mjs"), `
    import { appendFileSync } from "node:fs";
    const lists = { dns: "${dns}".split(" "), site: "${site}".split(" ") };
    globalThis.setTimeout = (callback) => setImmediate(callback);
    globalThis.fetch = async (url) => {
      const name = new URL(url).hostname === "cloudflare-dns.com" ? "dns" : "site";
      const answer = lists[name].length > 1 ? lists[name].shift() : lists[name][0];
      appendFileSync(process.env.LOG, name + "|" + answer + "\\n");

      if (answer === "blocked") {
        throw new TypeError("fetch failed");
      }

      return Response.json(answer === "yes" ? { Answer: [{}] } : {}, { status: answer === "error" ? 500 : 200 });
    };
  `);
  // Only the stand-ins are on the PATH, so that no real command can run.
  const env = {
    LOG: join(root, "log"),
    PATH: join(root, "bin"),
    NODE_OPTIONS: `--import=${pathToFileURL(join(root, "network.mjs"))}`,
  };
  const result = spawnSync(process.execPath, [join(root, "scripts", script), ...args], { env, encoding: "utf8" });

  return { ...result, root, ran: (await readFile(env.LOG, "utf8")).trim().split("\n") };
}

const MIGRATE = "npm|run|migrate|--|--local";
const LIST = "npx|cf|d1|migrations|list|test|--local";

test("try starts the server when all tables are there", options, async (t) => {
  const { status, ran, root } = await start(t, "try.mjs", {});
  assert.equal(status, 0);
  assert.deepEqual(ran, [MIGRATE, LIST, "npm|run|dev"]);
  assert.equal(await readFile(join(root, "worker/.dev.vars"), "utf8"), "example");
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
const TEN = Array(10).fill("site|yes");
const ONLINE = ["dns|yes", ...TEN];

test("go-live deploys and checks the address from the settings", options, async (t) => {
  const { status, stdout, ran } = await start(t, "go-live.mjs", { args: ["--profile", "me"] });
  assert.equal(status, 0);
  assert.match(stdout, /asks for a login/);
  assert.deepEqual(ran, [`${DEPLOY}|--profile|me`, ...ONLINE, SMOKE]);
});

test("go-live checks the address also after a failed deploy, and still fails", options, async (t) => {
  const { status, stdout, stderr, ran } = await start(t, "go-live.mjs", { npm: 1 });
  assert.equal(status, 1);
  assert.match(stderr, /deploy failed/);
  assert.doesNotMatch(stdout, /asks for a login/);
  assert.deepEqual(ran, [DEPLOY, ...ONLINE, SMOKE]);
});

test("go-live names the Worker and the account when the check fails", options, async (t) => {
  const { status, stderr } = await start(t, "go-live.mjs", { smoke: 1 });
  assert.equal(status, 1);
  assert.match(stderr, /Delete the Worker "tracker"[^]*account account/);
});

test("go-live --check does not deploy", options, async (t) => {
  const { status, ran } = await start(t, "go-live.mjs", { args: ["--check"] });
  assert.equal(status, 0);
  assert.deepEqual(ran, [...ONLINE, SMOKE]);
});

test("go-live does not open a new address before it exists", options, async (t) => {
  const { status, stdout, ran } = await start(t, "go-live.mjs", { dns: "no no yes" });
  assert.equal(status, 0);
  assert.match(stdout, /Waiting for/);
  assert.deepEqual(ran, [DEPLOY, "dns|no", "dns|no", ...ONLINE, SMOKE]);
});

test("go-live fails without a check when the address stays missing", options, async (t) => {
  const { status, stderr, ran } = await start(t, "go-live.mjs", { dns: "no" });
  assert.equal(status, 1);
  assert.match(stderr, /does not exist yet/);
  assert.deepEqual(ran, [DEPLOY, ...Array(12).fill("dns|no")]);
});

test("go-live waits until a new address stops giving errors", options, async (t) => {
  const { status, ran } = await start(t, "go-live.mjs", { site: "yes error yes" });
  assert.equal(status, 0);
  assert.deepEqual(ran, [DEPLOY, "dns|yes", "site|yes", "site|error", ...Array(8).fill("site|yes"), ...TEN, SMOKE]);
});

test("go-live still checks an address that keeps failing", options, async (t) => {
  const { status, stderr, ran } = await start(t, "go-live.mjs", { site: "blocked", smoke: 1 });
  assert.equal(status, 1);
  assert.match(stderr, /up to 30 minutes/);
  assert.equal(ran.at(-1), SMOKE);
});

test("go-live also works where the DNS service is blocked", options, async (t) => {
  const { status, ran } = await start(t, "go-live.mjs", { dns: "blocked" });
  assert.equal(status, 0);
  assert.deepEqual(ran, [DEPLOY, "dns|blocked", ...TEN, SMOKE]);
});
