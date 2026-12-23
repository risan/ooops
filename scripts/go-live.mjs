// Deploys the Worker and checks the live address, also after a failed deploy:
// a part of it can be online already. With --check it only checks.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { accountId, hostname, workerName } from "../instance.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = process.argv.slice(2);

function run(command, options, env = {}) {
  const { status } = spawnSync(command, options, {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, ...env },
    shell: command === "npm" && process.platform === "win32",
  });

  return status === 0;
}

const deployed = args.includes("--check") || run("npm", ["run", "deploy", "--", ...args]);
const locked = run(process.execPath, ["scripts/smoke.mjs"], { SNAG_URL: `https://${hostname}` });

if (!deployed) {
  console.error("\nThe deploy failed. A part of it can be online, so the check above still matters.");
}

if (!locked) {
  console.error(`
The check of https://${hostname} failed.
- No answer yet? A new address can need a few minutes. Then run: npm run go-live -- --check
- Does it open without a login? Delete the Worker "${workerName}" in the Cloudflare
  dashboard, in the account ${accountId}. Then correct the Access application.`);
}

if (deployed && locked) {
  console.log(`\nhttps://${hostname} is online, and it asks for a login.`);
}

process.exitCode = deployed && locked ? 0 : 1;
