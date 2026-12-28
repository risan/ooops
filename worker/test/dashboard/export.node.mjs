import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildRelease, publishMaps } from "../../../scripts/app-maps.mjs";
import { exportApp } from "../../../scripts/export-app.mjs";

const TOKEN = "ooops_" + "0123456789abcdef".repeat(4);
const FILES = ["LICENSE", "breadcrumbs.js", "fingerprint.js", "index.d.ts", "index.js", "noise.d.ts", "noise.js", "platform.js", "redact.js", "upload-maps.d.mts", "upload-maps.mjs", "worker.d.ts", "worker.js"];

// A clean repository in place of this one, which has changes during development.
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), "ooops-export-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const checkout = join(root, "checkout");
  await mkdir(checkout);
  await writeFile(join(checkout, "file.txt"), "one");
  const git = (...args) => execFileSync("git", ["-C", checkout, "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "one");

  return { checkout, git, commit: git("rev-parse", "HEAD"), target: join(root, "app", "vendor", "ooops") };
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

// Fast files in place of the real build, for the tests of the target.
const twoFiles = async () => ({ "a.js": "a", "b.js": "b" });

async function contents(directory) {
  const names = (await readdir(directory)).sort();

  return Object.fromEntries(await Promise.all(names.map(async (name) => [name, await readFile(join(directory, name), "utf8")])));
}

test("the exported types work in a Worker without browser types", async (t) => {
  const { checkout, target } = await setup(t);
  await exportApp(target, checkout);
  const app = join(target, "..", "app.ts");
  await writeFile(app, `import { workerClient } from "./ooops/worker.js";
import { STALE_FILES } from "./ooops/index.js";
const errors = workerClient({ endpoint: "https://a.test", key: "k", ignore: [STALE_FILES] });
export default errors.watch({
  async fetch(request: Request, env: Env, context: ExecutionContext) {
    errors.captureException(new Error("x"), context, { tags: { part: "a" } });
    return new Response(request.url);
  },
}) satisfies ExportedHandler<Env>;
// @ts-expect-error A browser option.
workerClient({ endpoint: "", key: "", breadcrumbs: true });
// @ts-expect-error The context is missing.
errors.captureException(new Error("x"));
`);
  const types = join(import.meta.dirname, "../../.cloudflare/types/index.d.ts");
  const flags = ["--ignoreConfig", "--noEmit", "--strict", "--target", "ES2024", "--lib", "ES2024", "--module", "ESNext", "--moduleResolution", "bundler", "--types", ""];
  const worker = join(import.meta.dirname, "../..");
  const { stdout, error } = spawnSync(join(worker, "../node_modules/.bin/tsc"), [...flags, app, types], { cwd: worker, encoding: "utf8" });
  assert.equal(error, undefined);
  // The types of the Worker also load its source and settings, which need their own options.
  assert.deepEqual(stdout.split("\n").filter((line) => line.includes("error TS") && !/^(src\/|cloudflare\.config\.ts)/.test(line)), []);
});

test("an export matches its manifest, and a second one is identical", async (t) => {
  const { checkout, commit, target } = await setup(t);
  await exportApp(target, checkout);
  const first = await contents(target);
  assert.deepEqual(Object.keys(first), [...FILES, "manifest.json"].sort());
  const manifest = JSON.parse(first["manifest.json"]);
  assert.equal(manifest.generator, "ooops-export");
  assert.equal(manifest.commit, commit);
  assert.deepEqual(Object.keys(manifest.files), FILES);

  for (const name of FILES) {
    assert.equal(manifest.files[name], sha256(first[name]), name);

    // Only node: modules and the files next to it.
    for (const [, source] of first[name].matchAll(/^(?:import|export)\b[^;]*?from\s*"([^"]+)"/gm)) {
      assert.ok(source.startsWith("node:") || FILES.includes(source.replace("./", "")), `${name} imports ${source}`);
    }
  }

  const repository = new URL("../../../", import.meta.url);
  assert.ok(first.LICENSE.startsWith((await readFile(new URL("LICENSE", repository), "utf8")).trim()));

  // esbuild writes the path of each bundled file in a comment.
  const bundled = new Map([...first["upload-maps.mjs"].matchAll(/^\/\/ (?:\.\.\/)*(.*node_modules\/((?:@[^/]+\/)?[^/]+))/gm)].map(([, path, name]) => [path, name]));
  assert.ok(bundled.size > 0);

  for (const [path, name] of bundled) {
    const text = (await readFile(new URL(`${path}/LICENSE`, repository), "utf8")).trim();
    assert.ok(text.length > 0 && first.LICENSE.includes(`upload-maps.mjs contains ${name}:\n\n${text}`), `${path} has no license text`);
  }

  await exportApp(target, checkout);
  assert.deepEqual(await contents(target), first);
  const client = await import(pathToFileURL(join(target, "index.js")));
  assert.equal(typeof client.init, "function");
});

test("an export replaces its own files and removes one that no longer exists", async (t) => {
  const { checkout, target } = await setup(t);
  await exportApp(target, checkout, async () => ({ "a.js": "old", "gone.js": "gone" }));
  await exportApp(target, checkout, twoFiles);
  const { "manifest.json": manifest, ...files } = await contents(target);
  assert.deepEqual(files, await twoFiles());
  assert.deepEqual(JSON.parse(manifest).files, { "a.js": sha256("a"), "b.js": sha256("b") });
});

test("an export refuses uncommitted changes and leaves the target alone", async (t) => {
  const { checkout, git, target } = await setup(t);
  // A user setting must not hide a new module.
  git("config", "status.showUntrackedFiles", "no");

  for (const name of ["file.txt", "new.txt"]) {
    await writeFile(join(checkout, name), "two");
    await assert.rejects(exportApp(target, checkout, twoFiles), /uncommitted changes/);
    await assert.rejects(readdir(target), /ENOENT/);
    await writeFile(join(checkout, "file.txt"), "one");
  }

  await assert.rejects(exportApp(undefined, checkout, twoFiles), /Usage/);
});

test("an export refuses when the commit or the working tree changes during the build", async (t) => {
  const { checkout, git, target } = await setup(t);
  const during = (change) => exportApp(target, checkout, async () => {
    await change();

    return twoFiles();
  });

  await assert.rejects(during(() => writeFile(join(checkout, "file.txt"), "two")), /uncommitted changes/);
  await assert.rejects(readdir(target), /ENOENT/);
  await writeFile(join(checkout, "file.txt"), "one");
  await assert.rejects(during(() => git("commit", "-q", "--allow-empty", "-m", "two")), /commit of Ooops changed/);
  await assert.rejects(readdir(target), /ENOENT/);
});

test("an export refuses files that it did not write or that changed, and touches nothing", async (t) => {
  const { checkout, target } = await setup(t);
  const refuses = async (names, build = twoFiles) => {
    await assert.rejects(exportApp(target, checkout, build), (error) => {
      assert.match(error.message, new RegExp(": " + names.replaceAll(".", "\\.") + "\\. Restore the directory with git or remove"));

      return true;
    });
  };
  const commit = "0".repeat(40);
  const foreign = [
    { "a.js": "a" },
    { "manifest.json": '{"name":"app"}' },
    { "manifest.json": "{" },
    { "manifest.json": '{"generator":"ooops-export"}', "a.js": "a" },
    // An entry with the right hash, but without the identifier.
    { "a.js": "a", "manifest.json": JSON.stringify({ commit, files: { "a.js": sha256("a") } }) },
  ];

  for (const files of foreign) {
    await mkdir(target, { recursive: true });

    for (const [name, text] of Object.entries(files)) {
      await writeFile(join(target, name), text);
    }

    await refuses(Object.keys(files).sort().join(", "));
    assert.deepEqual(await contents(target), files);
    await rm(target, { recursive: true });
  }

  await exportApp(target, checkout, twoFiles);
  const before = await contents(target);
  const mine = join(target, "mine.js");

  for (const add of [() => writeFile(mine, "app"), () => mkdir(mine), () => symlink(checkout, mine)]) {
    await add();
    await refuses("mine.js");
    await rm(mine, { recursive: true });
    assert.deepEqual(await contents(target), before);
  }

  // A file that appears during the build counts too.
  await refuses("mine.js", async () => {
    await writeFile(mine, "app");

    return twoFiles();
  });
  assert.deepEqual(await contents(target), { ...before, "mine.js": "app" });
  await rm(mine);

  // Changed by hand, which is also what an export that stopped halfway leaves.
  await writeFile(join(target, "a.js"), "changed");
  await refuses("a.js", async () => ({ "b.js": "new" }));
  assert.deepEqual(await contents(target), { ...before, "a.js": "changed" });
});

test("the exported uploader works on its own and makes no request on import", async (t) => {
  const { checkout, target } = await setup(t);
  await exportApp(target, checkout);
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network request");
  });
  const uploader = await import(pathToFileURL(join(target, "upload-maps.mjs")));
  assert.deepEqual(Object.keys(uploader).sort(), ["buildRelease", "publishMaps", "uploadMaps"]);
  const code = await readFile(join(target, "upload-maps.mjs"), "utf8");
  assert.doesNotMatch(code, /cloudflared|CF_Authorization|child_process|process\.argv|api\/admin/);
  // Readable: names and lines are kept.
  assert.match(code, /async function uploadMaps\(token, release, directory/);

  const build = join(target, "..", "dist");
  await mkdir(build);
  await writeFile(join(build, "app.js.map"), JSON.stringify({ version: 3, sources: ["a.ts"], names: [], mappings: "AAAA" }));
  const requests = [];
  const count = await uploader.uploadMaps(TOKEN, "abc", build, "/", async (url, init) => {
    requests.push({ url, init });

    return Response.json({ ok: true });
  });
  assert.equal(count, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://errors.risanb.com/api/source-maps");
  assert.equal(requests[0].init.redirect, "manual");
  assert.equal(requests[0].init.headers.Authorization, "Bearer " + TOKEN);
  assert.equal(JSON.parse(requests[0].init.body).asset, "/app.js");
  assert.equal(fetch.mock.callCount(), 0);
});

const MAIN_BUILD = { WORKERS_CI: "1", WORKERS_CI_BRANCH: "main", WORKERS_CI_COMMIT_SHA: "0123456789abcdef", OOOPS_UPLOAD_TOKEN: TOKEN };

// A build of an app, with what publishMaps() prints and sends.
async function appBuild(t, respond = () => Response.json({ ok: true })) {
  const directory = await mkdtemp(join(tmpdir(), "ooops-app-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await mkdir(join(directory, "assets"));
  await writeFile(join(directory, "assets/app.js"), "run()");
  await writeFile(join(directory, "assets/app.js.map"), JSON.stringify({ version: 3, sources: ["a.ts"], sourcesContent: ["private"], names: [], mappings: "AAAA" }));
  await writeFile(join(directory, "style.css.map"), "{}");
  const output = [];
  const requests = [];

  for (const method of ["log", "warn"]) {
    t.mock.method(console, method, (text) => output.push(text));
  }

  const publish = (env) => publishMaps(directory, {
    prefix: "/shop/",
    env,
    request: async (url, init) => {
      requests.push(JSON.parse(init.body));

      return respond();
    },
  });

  return { directory, output, requests, publish };
}

const mapsIn = async (directory) => (await readdir(directory, { recursive: true })).filter((name) => name.includes(".map"));

test("a build of main uploads its maps under the release of the page, then deletes them", async (t) => {
  const { directory, output, requests, publish } = await appBuild(t);
  await publish(MAIN_BUILD);
  assert.deepEqual(requests.map(({ asset, release }) => [asset, release]), [["/shop/assets/app.js", buildRelease(MAIN_BUILD)]]);
  assert.equal(buildRelease(MAIN_BUILD), "0123456");
  assert.equal(buildRelease({}), undefined);
  assert.doesNotMatch(JSON.stringify(requests), /private/);
  assert.deepEqual(output, ["Uploaded 1 source maps for release 0123456."]);
  assert.deepEqual(await mapsIn(directory), []);
  assert.deepEqual(await readdir(join(directory, "assets")), ["app.js"]);
});

test("a failed upload only warns, without the token, and the maps are still deleted", async (t) => {
  const { directory, output, publish } = await appBuild(t, () => new Response(TOKEN, { status: 401 }));
  await publish(MAIN_BUILD);
  assert.equal(output.length, 1);
  assert.match(output[0], /^Warning: source maps are missing.*HTTP 401/);
  assert.ok(!output[0].includes(TOKEN));
  assert.deepEqual(await mapsIn(directory), []);
});

test("other builds upload nothing and delete the maps too", async (t) => {
  for (const change of [{ WORKERS_CI: undefined }, { WORKERS_CI: "0" }, { WORKERS_CI_BRANCH: "feature" }, { WORKERS_CI_BRANCH: undefined }, { OOOPS_UPLOAD_TOKEN: undefined }]) {
    const { directory, requests, publish } = await appBuild(t);
    await publish({ ...MAIN_BUILD, ...change });
    assert.deepEqual(requests, []);
    assert.deepEqual(await mapsIn(directory), []);
  }
});

test("compressed copies of maps are deleted too", async (t) => {
  const { directory, publish } = await appBuild(t);

  for (const ending of ["gz", "br"]) {
    await writeFile(join(directory, `assets/app.js.map.${ending}`), "");
  }

  await publish({});
  assert.deepEqual(await mapsIn(directory), []);
});

test("maps behind a link to another directory are left alone", async (t) => {
  const { directory, publish } = await appBuild(t);
  const other = await appBuild(t);
  await symlink(other.directory, join(directory, "linked"));
  await publish(MAIN_BUILD);
  assert.equal((await mapsIn(other.directory)).length, 2);
  await rm(join(directory, "linked"));
  assert.deepEqual(await mapsIn(directory), []);
});

test("a map that cannot be deleted stops the build", async (t) => {
  const { directory, publish } = await appBuild(t);
  // rm() refuses a directory.
  await mkdir(join(directory, "stuck.js.map"));
  await assert.rejects(publish({}));
});
