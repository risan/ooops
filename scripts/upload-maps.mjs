// Uploads maps with a project's token. No owner login and no command line in
// here, so that other repos can bundle it into their build.
import { readdir, readFile, stat } from "node:fs/promises";
import { resolve, relative, sep } from "node:path";
import { setTimeout } from "node:timers/promises";
import { MAX_MAP_BYTES, assetPath, checkMapAsset, parseMap, publishableAsset } from "../dashboard/trace.js";
import { hostname } from "../instance.mjs";

export const origin = `https://${hostname}`;
export const USAGE = "Usage: npm run publish:maps -- <project-id> <exact-release> <build-dir> [url-prefix]";

const ATTEMPTS = 3;
const REQUEST_TIMEOUT = 30_000;
const OUT_OF_TIME = { problem: "time limit", stop: true };

async function readMap(root, path, prefix) {
  // Escape literal URL delimiters, then use the same pathname rules as browser stacks.
  const name = relative(root, path).slice(0, -4).split(sep).join("/").replace(/[%?#\\]/g, encodeURIComponent);
  const asset = assetPath(prefix.replace(/\/$/, "") + "/" + name);

  if (!publishableAsset(asset)) {
    return { problem: "unsupported asset path" };
  }

  try {
    if ((await stat(path)).size > MAX_MAP_BYTES) {
      return { problem: "map over 10 MiB" };
    }

    const text = await readFile(path, "utf8");
    checkMapAsset(parseMap(text), asset);
    const { version, sources, names, mappings, file, sourceRoot } = JSON.parse(text);

    return { asset, map: { version, sources, names, mappings, file, sourceRoot } };
  } catch {
    return { problem: "invalid source map or mismatched generated filename" };
  }
}

// One map. `stop` means that the other maps would fail in the same way, or
// that waiting for each of them would hold the build for too long.
// `left` gives the milliseconds that the whole upload still has.
async function sendMap(url, headers, body, request, retryDelay, left) {
  let result;

  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      if (left() <= retryDelay) {
        return OUT_OF_TIME;
      }

      await setTimeout(retryDelay);
    }

    const time = left();

    if (time < 1) {
      return OUT_OF_TIME;
    }

    try {
      const response = await request(url, {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(Math.ceil(Math.min(REQUEST_TIMEOUT, time))),
        body,
      });
      result = { status: response.status, text: await response.text() };
    } catch {
      result = null;
    }

    if (result && result.status < 500) {
      break;
    }
  }

  if (!result) {
    return left() < 1 ? OUT_OF_TIME : { problem: "no answer from the server", stop: true };
  }

  const { status, text } = result;

  if (status >= 400) {
    return { problem: "HTTP " + status, stop: status === 401 || status === 429 };
  }

  // Anything else, such as a redirect to a login page, is not from Ooops!.
  return isStored(text) && status === 200 ? {} : { problem: "unexpected answer, HTTP " + status, stop: true };
}

function isStored(text) {
  try {
    return JSON.parse(text).ok === true;
  } catch {
    return false;
  }
}

// Uploads every map in `directory` that it can, and then throws when any is
// missing. connect() returns the endpoint path, its headers and body fields;
// it is called once, when there is something to send. `timeLimit` is for the
// whole upload in milliseconds, so that a slow server cannot hold a build.
export async function sendMaps(release, directory, prefix, connect, request, { retryDelay = 1000, timeLimit = 180_000 } = {}) {
  const end = performance.now() + timeLimit;
  const left = () => end - performance.now();

  if (!release || release.length > 200 || !directory ||
      !/^\/(?!\/)[^?#\\\s]*$/.test(prefix) || new URL(prefix, origin).pathname !== prefix) {
    throw new Error(USAGE);
  }

  const root = resolve(directory);
  const paths = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && /\.[cm]?js\.map$/.test(entry.name))
    .map(entry => resolve(entry.parentPath, entry.name))
    .sort();

  if (!paths.length) {
    throw new Error("No generated JavaScript maps found.");
  }

  const { path: endpoint, headers, fields } = await connect();
  const problems = new Set();
  let stored = 0;

  for (const path of paths) {
    if (left() < 1) {
      problems.add(OUT_OF_TIME.problem);
      break;
    }

    const { asset, map, problem } = await readMap(root, path, prefix);

    if (problem) {
      problems.add(problem);
      continue;
    }

    const body = JSON.stringify({ ...fields, release, asset, map });
    const outcome = await sendMap(origin + endpoint, headers, body, request, retryDelay, left);

    if (!outcome.problem) {
      stored += 1;
      continue;
    }

    problems.add(outcome.problem);

    if (outcome.stop) {
      break;
    }
  }

  if (problems.size) {
    throw new Error("Map publication failed: " + stored + " stored, " + (paths.length - stored) + " failed or not sent (" +
      [...problems].join("; ") + "). Check the login or upload token, release identity and storage limits.");
  }

  return stored;
}

// The token decides the project.
export async function uploadMaps(token, release, directory, prefix = "/", request = fetch, options) {
  if (!/^ooops_[0-9a-f]{64}$/.test(token)) {
    throw new Error("The upload token is malformed. Create one under Projects in the dashboard.");
  }

  return sendMaps(release, directory, prefix, async () => ({
    path: "/api/source-maps",
    headers: { Authorization: "Bearer " + token },
  }), request, options);
}
