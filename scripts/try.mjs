// Starts Ooops! on this computer: settings, local tables, then the dev server.
import { spawnSync } from "node:child_process";
import { constants, copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { databaseId } from "../instance.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

try {
  copyFileSync(`${root}/worker/.dev.vars.example`, `${root}/worker/.dev.vars`, constants.COPYFILE_EXCL);
} catch (error) {
  if (error.code !== "EEXIST") {
    throw error;
  }
}

function run(...args) {
  const { status } = spawnSync("npm", ["run", ...args], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });

  if (status !== 0) {
    process.exit(status ?? 1);
  }
}

run("migrate", "--", "--local");

// The command above also succeeds when the answer is no or a migration fails.
const pending = spawnSync("npx", ["cf", "d1", "migrations", "list", databaseId, "--local"], {
  cwd: `${root}/worker`,
  encoding: "utf8",
  shell: process.platform === "win32",
});

if (pending.status !== 0) {
  console.error(`\nCould not check the tables.\n${pending.stderr ?? pending.error}`);
  process.exit(1);
}

if (pending.stdout.trim() !== "[]") {
  console.error("\nThe tables are not ready. Run this again and answer yes.");
  process.exit(1);
}

console.log("\nOpen http://localhost:8787 and log in with the password from worker/.dev.vars\n");
run("dev");
