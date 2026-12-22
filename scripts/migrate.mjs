// Applies the new D1 migrations to the database in instance.mjs, or with
// --local to the one that `npm run dev` uses.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { accountId, databaseId } from "../instance.mjs";

const { status } = spawnSync("npx", ["cf", "d1", "migrations", "apply", databaseId, ...process.argv.slice(2)], {
  cwd: fileURLToPath(new URL("../worker", import.meta.url)),
  stdio: "inherit",
  // cf prefers this variable over the config, so another value must not win.
  env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId },
  shell: process.platform === "win32",
});

process.exitCode = status ?? 1;
