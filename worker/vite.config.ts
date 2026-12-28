import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

// Bundles the Worker for `cf deploy` and dev.mjs. dist/ is the dashboard that
// `npm run build:dashboard` made.
export default defineConfig({
  publicDir: "dist",
  build: { outDir: ".cloudflare/build" },
  plugins: [cloudflare()],
});
