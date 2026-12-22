import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  publicDir: "static",
  plugins: [vue(), tailwindcss()],
  build: { outDir: "../worker/dist", emptyOutDir: true },
});
