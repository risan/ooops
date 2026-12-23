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

function get(url, headers) {
  return fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(5000) });
}

// Asks Cloudflare instead of this computer. A computer that looks up a new
// address too early can remember for 30 minutes that it does not exist.
async function exists() {
  try {
    const response = await get(`https://cloudflare-dns.com/dns-query?name=${hostname}&type=A`, { Accept: "application/dns-json" });

    return Boolean((await response.json()).Answer);
  } catch {
    return true; // Some networks block this service.
  }
}

// Cloudflare needs about a minute to bring a new Worker to all its servers. Until
// then, some requests get an error 500.
async function answers() {
  try {
    const responses = await Promise.all(Array.from({ length: 10 }, () => get(`https://${hostname}/api/health`)));

    return responses.every(({ status }) => status < 500);
  } catch {
    return false;
  }
}

// Returns if the address exists. It can still give errors after the last attempt.
async function waitForAddress() {
  let found = false;

  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (attempt === 1) {
      console.log(`\nWaiting for https://${hostname}. A new address needs about a minute.`);
    }

    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }

    found ||= await exists();

    if (found && await answers()) {
      break;
    }
  }

  return found;
}

const deployed = args.includes("--check") || run("npm", ["run", "deploy", "--", ...args]);
const found = await waitForAddress();
const locked = found && run(process.execPath, ["scripts/smoke.mjs"], { SNAG_URL: `https://${hostname}` });

if (!deployed) {
  console.error("\nThe deploy failed. A part of it can be online, so the result of the check still matters.");
}

if (!found) {
  console.error(`
https://${hostname} does not exist yet. Wait a few minutes, then run:
  npm run go-live -- --check`);
}

if (found && !locked) {
  console.error(`
The check of https://${hostname} failed.
- Does it open without a login? Delete the Worker "${workerName}" in the Cloudflare
  dashboard, in the account ${accountId}. Then correct the Access application.
- No answer, or an error 500? That is normal for a new address, for up to 30 minutes.
  Do not use the address before this passes: npm run go-live -- --check`);
}

if (deployed && locked) {
  console.log(`\nhttps://${hostname} is online, and it asks for a login.`);
}

process.exitCode = deployed && locked ? 0 : 1;
