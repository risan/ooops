import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations(path.join(import.meta.dirname, "migrations"));

      return {
        config: "./cloudflare.config.ts",
        miniflare: {
          // Fixed values so a local .dev.vars cannot change test results.
          bindings: {
            TEST_MIGRATIONS: migrations,
            ADMIN_PASSWORD: "test-password-0123456789",
            AUTH_MODE: "password",
            ACCESS_TEAM_DOMAIN: "",
            ACCESS_AUD: "",
            ACCESS_MCP_AUD: "",
            ALERT_EMAIL: "",
          },
        },
      };
    }),
  ],
  test: {
    maxWorkers: 2,
    setupFiles: ["./test/setup.ts"],
  },
});
