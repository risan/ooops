import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
	// Personal account, pinned so no command here can reach another account.
	accountId: "173fc2c75513f9dd23fed5f1a2901cb7",
	worker: {
		name: "snag",
		compatibilityDate: "2026-12-16",
		entrypoint: "src/index.ts",
		domains: ["errors.risanb.com"],
		assets: {
			runWorkerFirst: [
				"/api/*",
				"/mcp",
			],
		},
		triggers: [
			triggers.scheduled({
				schedule: "*/5 * * * *",
			}),
		],
		env: {
			DAILY_WRITE_BUDGET: bindings.text("50000"),
			STORAGE_SOFT_BYTES: bindings.text("400000000"),
			RETENTION_DAYS: bindings.text("30"),
			ISSUE_RETENTION_DAYS: bindings.text("90"),
			CLEANUP_MAX_ROWS: bindings.text("5000"),
			AUTH_MODE: bindings.text("access"),
			ACCESS_TEAM_DOMAIN: bindings.text("risan.cloudflareaccess.com"),
			ACCESS_MCP_AUD: bindings.text("a33b1a6f6f86c927060af11bfd65332e2ad55735f693dee7b0ae9aa52efa25b5"),
			ACCESS_AUD: bindings.text("562c3c0ca44d1e06cbe695c3a456665b0c76fdee8ffe61b749c079cb402a1f7f"),
			// The recipient is the ALERT_EMAIL secret. Without it no mail is sent.
			ALERT_FROM: bindings.text("alerts@errors.risanb.com"),
			EMAIL: bindings.sendEmail({ allowedSenderAddresses: ["alerts@errors.risanb.com"] }),
			DB: bindings.d1({
				name: "snag",
				id: "83d41b0a-81df-4dc3-9a48-f4e0ab11f88f",
			}),
			ASSETS: bindings.assets(),
		},
	},
});
