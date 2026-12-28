// Runs the same package as a deploy, on this computer, with the local tables of
// `npm run migrate -- --local`. `cf dev` is no option: it leaves out _headers and
// does not let .dev.vars replace a setting such as AUTH_MODE.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, watch } from "node:fs";
import { parseEnv } from "node:util";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

process.chdir(import.meta.dirname);

const output = ".cloudflare/output/v1/workers/default";

function pack() {
  return spawnSync("npx", ["vite", "build", "--logLevel", "warn"], { stdio: "inherit", shell: process.platform === "win32" }).status === 0;
}

function options() {
  const { assets, compatibilityDate, env, manifest } = JSON.parse(readFileSync(`${output}/worker.config.json`, "utf8"));
  const texts = Object.entries(env).filter(([, { type }]) => type === "text").map(([name, { value }]) => [name, value]);
  const local = existsSync(".dev.vars") ? parseEnv(readFileSync(".dev.vars", "utf8")) : {};

  return convertV4MiniflareOptions({
    modules: [{ type: "ESModule", path: `${output}/bundle/${manifest.mainModule}` }],
    modulesRoot: `${output}/bundle`,
    compatibilityDate,
    bindings: { ...Object.fromEntries(texts), ...local },
    d1Databases: { DB: env.DB.id },
    resourcePersistencePath: ".cloudflare/state/v3",
    // Writes each mail to the terminal and sends nothing.
    email: { send_email: env.EMAIL ? [{ name: "EMAIL" }] : [] },
    assets: {
      directory: `${output}/assets`,
      binding: "ASSETS",
      routerConfig: { has_user_worker: true },
      run_worker_first: assets.runWorkerFirst,
    },
    host: "localhost",
    port: 8787,
    cf: false,
  });
}

if (!pack()) {
  process.exit(1);
}

const server = new Miniflare(options());
console.log(`Ready on ${(await server.ready).origin}`);

let timer;

// An editor can write a file in several steps, so this waits a moment.
watch("src", { recursive: true }, () => {
  clearTimeout(timer);
  timer = setTimeout(async () => {
    if (pack()) {
      await server.setOptions(options());
      console.log("Reloaded");
    }
  }, 100);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, async () => {
    await server.dispose();
    process.exit(0);
  });
}
