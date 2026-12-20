import { build } from "esbuild";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const check = process.argv.includes("--check");
const result = await build({
  absWorkingDir: fileURLToPath(new URL("..", import.meta.url)),
  entryPoints: ["dashboard/sourcemaps.js"],
  outfile: "public/sourcemaps.js",
  bundle: true,
  write: !check,
  format: "iife",
  globalName: "SnagSourceMaps",
  target: "es2020",
  legalComments: "eof",
});

if (check) {
  const current = await readFile(new URL("../public/sourcemaps.js", import.meta.url), "utf8");

  if (current !== result.outputFiles[0].text) {
    throw new Error("Source map bundle is stale. Run npm run build:dashboard --workspace worker and commit public/sourcemaps.js.");
  }
}
