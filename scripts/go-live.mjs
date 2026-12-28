// Deploys the Worker and checks the live address, also after a failed deploy:
// a part of it can be online already. With --check it only checks.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { accountId, hostname, workerName } from "../instance.mjs";

// Other options of `cf deploy`, such as --dry-run, would make "online" untrue.
const { values: { check, profile } } = parseArgs({
  options: { check: { type: "boolean" }, profile: { type: "string" } },
});

// The exit codes of smoke.mjs.
const PASSED = 0;
const OPEN = 3;
const NO_ANSWER = 4;

const WAIT = 120_000;
const SPREAD = 30_000;
const ONE_CHECK = 30_000;
const root = fileURLToPath(new URL("..", import.meta.url));
const address = `https://${hostname}`;

// `cf deploy` also ends without an error when someone answers no to a question,
// so only the version that it writes to this file proves a deploy. cf has kept
// the old name of the variable.
function deploy() {
  try {
    const output = join(mkdtempSync(join(tmpdir(), "ooops-deploy-")), "output");
    const { status } = spawnSync("npm", ["run", "deploy", "--", ...(profile ? ["--profile", profile] : [])], {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, WRANGLER_OUTPUT_FILE_PATH: output },
      shell: process.platform === "win32",
    });
    const records = readFileSync(output, "utf8").trim().split("\n").map((line) => JSON.parse(line));

    return status === 0 && records.some(({ type, version_id: version }) => type === "deploy" && version);
  } catch (error) {
    // The check must also run now, because the Worker can be online.
    console.error(`No proof of a deploy: ${error.message}`);

    return false;
  }
}

function smoke() {
  return spawnSync(process.execPath, ["scripts/smoke.mjs"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, SNAG_URL: address },
    timeout: ONE_CHECK,
  });
}

// Every deploy may be for a new address, and so is one that a service does not know.
let maybeNew = !check;

// Asks others and not this computer: a computer that looks up a new address too
// early can remember for 30 minutes that it does not exist.
async function exists() {
  let state = "unknown";

  for (const service of ["https://cloudflare-dns.com/dns-query", "https://dns.google/resolve"]) {
    try {
      const response = await fetch(`${service}?name=${hostname}&type=A`, {
        headers: { Accept: "application/dns-json" },
        signal: AbortSignal.timeout(4000),
      });
      const { Status, Answer = [] } = await response.json();

      if (response.ok && Answer.some(({ type }) => type === 1)) {
        return "found";
      }

      // 0 is a normal answer, and 3 means that the name does not exist.
      if (response.ok && (Status === 0 || Status === 3)) {
        state = "missing";
        maybeNew = true;
      }
    } catch {
      // Some networks block these services.
    }
  }

  return state;
}

function pause(time) {
  return new Promise((resolve) => setTimeout(resolve, time));
}

// A new address needs about a minute. Until then it is not in DNS, or some
// requests get an error 500, so this repeats the check.
//
// The DNS servers do not all get a new address at the same moment. A lookup from
// here in the first seconds can still get "does not exist", so this waits first.
async function checkAddress() {
  const end = Date.now() + WAIT;
  let state;
  let result;

  for (;;) {
    if (state !== "found") {
      state = await exists();

      if (state === "found" && maybeNew) {
        console.log(`Found ${address}. Waiting 30 seconds before the check, because it may be new.`);
        await pause(SPREAD);
      }
    }

    if (state === "found") {
      result = smoke();

      // null means that the check took too long.
      result.status ??= NO_ANSWER;

      if (result.status !== NO_ANSWER) {
        break;
      }
    }

    if (Date.now() >= end) {
      break;
    }

    console.log(`Waiting for ${address}. A new address needs about a minute.`);
    await pause(5000);
  }

  return { state, result };
}

const AGAIN = "Do not use it before this passes:\n  npm run go-live -- --check";
const deployed = !check && deploy();
const { state, result } = await checkAddress();
const locked = result?.status === PASSED;

if (result) {
  console.log(`\n${result.stdout}${result.stderr}`);
}

if (state === "unknown") {
  console.error(`Not checked: this network blocks the DNS services that tell if ${address} exists.
Use another network. ${AGAIN}`);
} else if (state === "missing") {
  console.error(`${address} does not exist yet. It can still come online. ${AGAIN}`);
} else if (result.status === OPEN) {
  console.error(`DANGER: everyone can open ${address} without a login.
- A new installation: delete the Worker "${workerName}" in the Cloudflare dashboard,
  in the account ${accountId}. Then correct the Access application.
- An installation that you already used: correct its Access application now.`);
} else if (result.status === NO_ANSWER) {
  console.error(`${address} does not answer well yet. This is normal for a new address, for up to
30 minutes. ${AGAIN}`);
} else if (!locked) {
  console.error(`The last line of the check shows what is wrong. Do not use the address before you
corrected it:
- In the Access application: then run npm run go-live -- --check
- In instance.mjs: then run npm run go-live, because the Worker needs the new values.`);
}

if (!check && !deployed) {
  console.error("\nThe deploy did not finish. Correct that and run npm run go-live again: --check does not deploy.");
}

if (locked && check) {
  console.log(`${address} asks for a login. This does not tell if your last deploy worked.`);
}

if (locked && deployed) {
  console.log(`${address} is online, and it asks for a login.`);
}

process.exitCode = locked && (check || deployed) ? 0 : 1;
