import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// The stand-ins are shell scripts, which Windows does not run.
const options = { skip: process.platform === "win32" };

// Runs a copy of a script with stand-ins for all that it starts. Each command
// is logged with | between its arguments.
async function start(t, script, { args = [], npm = 0, npx = 0, listing = "[]", smoke = 0 }) {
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
  // Only the stand-ins are on the PATH, so that no real command can run.
  const env = { LOG: join(root, "log"), PATH: join(root, "bin") };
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

test("go-live deploys and checks the address from the settings", options, async (t) => {
  const { status, stdout, ran } = await start(t, "go-live.mjs", { args: ["--profile", "me"] });
  assert.equal(status, 0);
  assert.match(stdout, /asks for a login/);
  assert.deepEqual(ran, [`${DEPLOY}|--profile|me`, SMOKE]);
});

test("go-live checks the address also after a failed deploy, and still fails", options, async (t) => {
  const { status, stdout, stderr, ran } = await start(t, "go-live.mjs", { npm: 1 });
  assert.equal(status, 1);
  assert.match(stderr, /deploy failed/);
  assert.doesNotMatch(stdout, /asks for a login/);
  assert.deepEqual(ran, [DEPLOY, SMOKE]);
});

test("go-live names the Worker and the account when the check fails", options, async (t) => {
  const { status, stderr } = await start(t, "go-live.mjs", { smoke: 1 });
  assert.equal(status, 1);
  assert.match(stderr, /Delete the Worker "tracker"[^]*account account/);
});

test("go-live --check does not deploy", options, async (t) => {
  const { status, ran } = await start(t, "go-live.mjs", { args: ["--check"] });
  assert.equal(status, 0);
  assert.deepEqual(ran, [SMOKE]);
});
