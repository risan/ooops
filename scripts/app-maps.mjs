// The source map step of an app that Cloudflare Workers Builds deploys.
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { uploadMaps } from "./upload-maps.mjs";

export { uploadMaps };

// The page must send the same release, or its stacks stay minified.
export function buildRelease(env = process.env) {
  return env.WORKERS_CI_COMMIT_SHA?.slice(0, 7);
}

async function uploadFromMain(directory, prefix, env, request) {
  // Nothing else ever uploads, also when somebody gives it the token.
  if (env.WORKERS_CI !== "1" || env.WORKERS_CI_BRANCH !== "main") {
    return;
  }

  if (!env.OOOPS_UPLOAD_TOKEN) {
    console.log("Source maps are not uploaded: OOOPS_UPLOAD_TOKEN is not set.");

    return;
  }

  try {
    const release = buildRelease(env);
    const stored = await uploadMaps(env.OOOPS_UPLOAD_TOKEN, release, directory, prefix, request);
    console.log(`Uploaded ${stored} source maps for release ${release}.`);
  } catch (error) {
    // Readable stacks are not worth a missed deploy.
    console.warn(`Warning: source maps are missing for this release. ${error.message}`);
  }
}

// Not the recursive readdir(), because it follows links to other directories.
async function findMaps(directory) {
  const maps = [];

  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);

    // Some builds also write compressed copies.
    if (/\.map(?:\.(?:gz|br|zst))?$/.test(entry.name)) {
      maps.push(path);
    } else if (entry.isDirectory()) {
      maps.push(...await findMaps(path));
    }
  }

  return maps;
}

// Uploads the maps in a build of `main`, and deletes them in every build. Maps
// hold the source code, so a failed deletion throws and must stop the build.
export async function publishMaps(directory, { prefix = "/", env = process.env, request = fetch } = {}) {
  await uploadFromMain(directory, prefix, env, request);

  for (const path of await findMaps(directory)) {
    await rm(path);
  }
}
