// Starts Ooops! on this computer: settings, local tables, then the dev server.
import { spawnSync } from "node:child_process";
import { constants, copyFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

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
console.log("\nOpen http://localhost:8787 and log in with the password from worker/.dev.vars\n");
run("dev");
