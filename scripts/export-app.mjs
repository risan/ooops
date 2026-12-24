// Writes the built client and a self-contained map uploader into an app, so
// that its build needs no Ooops checkout.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";

const run = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const MANIFEST = "manifest.json";
const GENERATOR = "ooops-export";
const DECLARATIONS = new Set(["index.d.ts", "noise.d.ts", "worker.d.ts"]);

async function cleanCommit(checkout) {
  const { stdout: changes } = await run("git", ["-C", checkout, "status", "--porcelain", "--untracked-files=normal"]);

  if (changes) {
    throw new Error("Ooops has uncommitted changes. Commit them first: the manifest names the commit.");
  }

  const { stdout } = await run("git", ["-C", checkout, "rev-parse", "HEAD"]);

  return stdout.trim();
}

async function buildClient() {
  const output = await mkdtemp(join(tmpdir(), "ooops-client-"));

  try {
    // A new directory, because client/dist can hold modules that are gone.
    await run("npm", ["run", "build", "-w", "client", "--", "--outDir", output], { cwd: root });
    const files = {};

    for (const name of await readdir(output)) {
      // The other declarations are internal, and need browser types.
      if (name.endsWith(".d.ts") && !DECLARATIONS.has(name)) {
        continue;
      }

      files[name] = await readFile(join(output, name), "utf8");
    }

    return files;
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}

async function bundleUploader() {
  const { metafile, outputFiles } = await build({
    stdin: { contents: 'export { buildRelease, publishMaps, uploadMaps } from "./scripts/app-maps.mjs";', resolveDir: root },
    absWorkingDir: root,
    banner: { js: "// Written by scripts/export-app.mjs in Ooops. Do not edit." },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    metafile: true,
    write: false,
  });
  const packages = new Set(Object.keys(metafile.inputs)
    .map((path) => /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(path)?.[0])
    .filter(Boolean));

  return { code: outputFiles[0].text, packages: [...packages].sort() };
}

// MIT asks that its text goes with every copy, also for the bundled packages.
async function licenses(packages) {
  const texts = [await readFile(join(root, "LICENSE"), "utf8")];

  for (const path of packages) {
    const name = path.split("node_modules/").at(-1);
    const text = await readFile(join(root, path, "LICENSE"), "utf8");
    texts.push(`upload-maps.mjs contains ${name}:\n\n${text}`);
  }

  return texts.map((text) => text.trim() + "\n").join("\n---\n\n");
}

async function buildFiles() {
  const { code, packages } = await bundleUploader();
  const types = await readFile(join(root, "scripts/app-maps.d.mts"), "utf8");

  return { LICENSE: await licenses(packages), ...await buildClient(), "upload-maps.mjs": code, "upload-maps.d.mts": types };
}

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

async function readManifest(target) {
  try {
    const { generator, files } = JSON.parse(await readFile(join(target, MANIFEST), "utf8"));

    // Any app can have a manifest.json, for example a web app manifest.
    return generator === GENERATOR ? files : null;
  } catch {
    return null;
  }
}

// The names in the target directory, when an earlier export wrote all of it and
// nobody changed it since. Anything else is refused.
async function ownFiles(target) {
  const entries = await readdir(target, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") {
      return [];
    }

    throw error;
  });
  const hashes = await readManifest(target);
  const refused = [];

  for (const entry of entries) {
    const own = hashes && entry.isFile() &&
      (entry.name === MANIFEST || hashes[entry.name] === sha256(await readFile(join(target, entry.name))));

    if (!own) {
      refused.push(entry.name);
    }
  }

  if (refused.length) {
    throw new Error("The target has files that are not from an export, or that changed since: " + refused.sort().join(", ") +
      ". Restore the directory with git or remove these files, then run the export again.");
  }

  return entries.map((entry) => entry.name);
}

// `checkout` is the working tree whose commit goes into the manifest, and
// `buildAll` makes the files. Both are arguments for the tests.
export async function exportApp(directory, checkout = root, buildAll = buildFiles) {
  if (!directory) {
    throw new Error("Usage: npm run export:app -- <target-dir>");
  }

  const target = resolve(directory);
  const commit = await cleanCommit(checkout);
  const files = await buildAll();
  const names = Object.keys(files).sort();
  const hashes = names.map((name) => [name, sha256(files[name])]);

  if (await cleanCommit(checkout) !== commit) {
    throw new Error("The commit of Ooops changed during the build. Run the export again.");
  }

  // Right before writing, so that a change during the build is not lost.
  const present = await ownFiles(target);
  await mkdir(target, { recursive: true });

  for (const name of present) {
    if (name !== MANIFEST && !names.includes(name)) {
      await rm(join(target, name));
    }
  }

  const manifest = { generator: GENERATOR, commit, files: Object.fromEntries(hashes) };
  await writeFile(join(target, MANIFEST), JSON.stringify(manifest, null, 2) + "\n");

  for (const name of names) {
    await writeFile(join(target, name), files[name]);
  }

  return { commit, names };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const { commit, names } = await exportApp(process.argv[2]);
    console.log("Wrote %s and %s from commit %s.", names.join(", "), MANIFEST, commit);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
