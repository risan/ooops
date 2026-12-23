import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

const script = new URL("../../../scripts/try.mjs", import.meta.url);

// The stand-ins are shell scripts, which Windows does not run.
const options = { skip: process.platform === "win32" };

// Runs a copy of the script with stand-ins for npm and npx.
async function start(t, { listing = "[]", listed = 0, migrated = 0 }) {
  const root = await mkdtemp(join(tmpdir(), "ooops-try-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await Promise.all(["scripts", "worker", "bin"].map((name) => mkdir(join(root, name))));
  await copyFile(script, join(root, "scripts/try.mjs"));
  await writeFile(join(root, "instance.mjs"), 'export const databaseId = "test";\n');
  await writeFile(join(root, "worker/.dev.vars.example"), "example");
  await writeFile(join(root, "bin/npm"), `#!/bin/sh\necho "npm $*" >> "$LOG"\nexit ${migrated}\n`, { mode: 0o755 });
  await writeFile(join(root, "bin/npx"), `#!/bin/sh\necho "npx $*" >> "$LOG"\necho '${listing}'\necho broken >&2\nexit ${listed}\n`, { mode: 0o755 });
  const env = { ...process.env, LOG: join(root, "log"), PATH: join(root, "bin") + delimiter + process.env.PATH };
  const result = spawnSync(process.execPath, [join(root, "scripts/try.mjs")], { env, encoding: "utf8" });

  return { ...result, root, ran: (await readFile(env.LOG, "utf8")).trim().split("\n") };
}

const MIGRATE = "npm run migrate -- --local";
const LIST = "npx cf d1 migrations list test --local";

test("the server starts when all tables are there", options, async (t) => {
  const { status, ran, root } = await start(t, {});
  assert.equal(status, 0);
  assert.deepEqual(ran, [MIGRATE, LIST, "npm run dev"]);
  assert.equal(await readFile(join(root, "worker/.dev.vars"), "utf8"), "example");
});

test("the server does not start with missing tables", options, async (t) => {
  const { status, stderr, ran } = await start(t, { listing: '[{"Name":"0001_init.sql"}]' });
  assert.equal(status, 1);
  assert.match(stderr, /not ready/);
  assert.deepEqual(ran, [MIGRATE, LIST]);
});

test("a failed check shows its error", options, async (t) => {
  const { status, stderr, ran } = await start(t, { listed: 1 });
  assert.equal(status, 1);
  assert.match(stderr, /Could not check the tables.\nbroken/);
  assert.deepEqual(ran, [MIGRATE, LIST]);
});

test("a failed migration stops everything", options, async (t) => {
  const { status, ran } = await start(t, { migrated: 3 });
  assert.equal(status, 3);
  assert.deepEqual(ran, [MIGRATE]);
});
