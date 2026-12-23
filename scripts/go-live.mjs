// Deploys the Worker and checks the live address, also after a failed deploy:
// a part of it can be online already. With --check it only checks.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { accountId, hostname, workerName } from "../instance.mjs";

// Other options of `cf deploy`, such as --dry-run, would make "online" untrue.
const { values: { check, profile } } = parseArgs({
  options: { check: { type: "boolean" }, profile: { type: "string" } },
});

const OPEN = 3; // The exit code of smoke.mjs for a dashboard without a login.
const ATTEMPTS = 15;
const root = fileURLToPath(new URL("..", import.meta.url));
const address = `https://${hostname}`;

function deploy() {
  const { status } = spawnSync("npm", ["run", "deploy", "--", ...(profile ? ["--profile", profile] : [])], {
    cwd: root,
    stdio: "inherit",
    shell: process.platform === "win32",
  });

  return status === 0;
}

function smoke() {
  return spawnSync(process.execPath, ["scripts/smoke.mjs"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, SNAG_URL: address },
  });
}

// Returns true or false, or null when no DNS service gives a clear answer.
async function exists() {
  for (const service of ["https://cloudflare-dns.com/dns-query", "https://dns.google/resolve"]) {
    try {
      const response = await fetch(`${service}?name=${hostname}&type=A`, {
        headers: { Accept: "application/dns-json" },
        signal: AbortSignal.timeout(4000),
      });
      const { Status, Answer = [] } = await response.json();

      // 0 is a normal answer, and 3 means that the name does not exist.
      if (response.ok && (Status === 0 || Status === 3)) {
        return Answer.some(({ type }) => type === 1);
      }
    } catch {
      // Some networks block these services. Try the next one.
    }
  }

  return null;
}

// A new address needs about a minute. Until then it is not in DNS, or some
// requests get an error 500, so this repeats the check. It returns undefined
// when the address does not exist.
async function checkAddress() {
  let found = false;
  let result;

  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    // A computer that looks up a new address too early can remember for 30
    // minutes that it does not exist. So ask others first, and without a clear
    // answer wait as long as possible.
    if (!found) {
      const answer = await exists();
      found = answer ?? attempt === ATTEMPTS;
    }

    if (found) {
      result = smoke();

      if (result.status === 0 || result.status === OPEN) {
        break;
      }
    }

    if (attempt === 1) {
      console.log(`\nWaiting for ${address}. A new address needs about a minute.`);
    }

    if (attempt < ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
  }

  return result;
}

const deployed = !check && deploy();
const result = await checkAddress();
const locked = result?.status === 0;

if (result) {
  console.log(`\n${result.stdout}${result.stderr}`);
}

if (result?.status === OPEN) {
  console.error(`DANGER: ${address} opens without a login.
- A new installation: delete the Worker "${workerName}" in the Cloudflare dashboard,
  in the account ${accountId}. Then correct the Access application.
- An installation that you already used: correct its Access application now.`);
} else if (!locked) {
  console.error(`${address} ${result ? "did not pass the check" : "does not exist yet"}.
This is normal for a new address, for up to 30 minutes. Do not use it before this passes:
  npm run go-live -- --check`);
}

if (!check && !deployed) {
  console.error("\nThe deploy failed. Correct the error above and run this again: --check does not deploy.");
}

if (locked && check) {
  console.log(`${address} asks for a login. This does not tell if your last deploy worked.`);
}

if (locked && deployed) {
  console.log(`${address} is online, and it asks for a login.`);
}

process.exitCode = locked && (check || deployed) ? 0 : 1;
