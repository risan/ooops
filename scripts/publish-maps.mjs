import { readdir, readFile, stat } from "node:fs/promises";
import { resolve, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { accessToken, origin } from "./access.mjs";
import { MAX_MAP_BYTES, assetPath, checkMapAsset, parseMap, publishableAsset } from "../dashboard/trace.js";

export async function publish(project, release, directory, prefix = "/", token = accessToken, request = fetch) {
  if (!/^[1-9]\d{0,14}$/.test(project) || !release || release.length > 200 || !directory ||
      !/^\/(?!\/)[^?#\\\s]*$/.test(prefix) || new URL(prefix, origin).pathname !== prefix) {
    throw new Error("Usage: npm run publish:maps -- <project-id> <exact-release> <build-dir> [url-prefix]");
  }

  const root = resolve(directory);
  const files = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && /\.[cm]?js\.map$/.test(entry.name));

  if (!files.length) {
    throw new Error("No generated JavaScript maps found.");
  }

  const jwt = await token().catch(() => "");

  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jwt)) {
    throw new Error("Sign in with cloudflared access login --quiet " + origin);
  }

  for (const file of files) {
    const path = resolve(file.parentPath, file.name);
    // Escape literal URL delimiters, then use the same pathname rules as browser stacks.
    const name = relative(root, path).slice(0, -4).split(sep).join("/").replace(/[%?#\\]/g, encodeURIComponent);
    const asset = assetPath(prefix.replace(/\/$/, "") + "/" + name);

    if (!publishableAsset(asset)) {
      throw new Error("Unsupported generated asset path.");
    }

    if ((await stat(path)).size > MAX_MAP_BYTES) {
      throw new Error("Map exceeds 10 MiB.");
    }

    let map;

    try {
      const text = await readFile(path, "utf8");
      checkMapAsset(parseMap(text), asset);
      const { version, sources, names, mappings, file: name, sourceRoot } = JSON.parse(text);
      map = { version, sources, names, mappings, file: name, sourceRoot };
    } catch {
      throw new Error("Invalid source map or mismatched generated filename.");
    }

    const result = await request(origin + "/api/admin/source-maps", {
      method: "PUT",
      headers: { Cookie: "CF_Authorization=" + jwt, Origin: origin, "Content-Type": "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(30000),
      body: JSON.stringify({ project_id: Number(project), release, asset, map }),
    }).catch(() => null);

    if (!result?.ok || !result.headers.get("content-type")?.includes("application/json") ||
        (await result.json().catch(() => null))?.ok !== true) {
      throw new Error("Map publication failed (HTTP " + (result?.status ?? "unavailable") + "). Check Access, release identity and storage limits.");
    }
  }

  return files.length;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , project, release, directory, prefix] = process.argv;

  try {
    const count = await publish(project, release, directory, prefix);
    console.log("Published %d private mapping(s). Exclude .map files from deployment.", count);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
