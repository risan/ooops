import { bindings, defineConfig, triggers } from "cf/config";
import * as instance from "../instance.mjs";

export default defineConfig({
	accountId: instance.accountId,
	worker: {
		name: instance.workerName,
		compatibilityDate: "2026-12-16",
		entrypoint: "src/index.ts",
		domains: [instance.hostname],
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
			ACCESS_TEAM_DOMAIN: bindings.text(instance.accessTeam),
			ACCESS_MCP_AUD: bindings.text(instance.mcpAud),
			ACCESS_AUD: bindings.text(instance.accessAud),
			// The recipient is the ALERT_EMAIL secret. Without it no mail is sent.
			...(instance.alertFrom && {
				ALERT_FROM: bindings.text(instance.alertFrom),
				EMAIL: bindings.sendEmail({ allowedSenderAddresses: [instance.alertFrom] }),
			}),
			DB: bindings.d1({
				name: instance.databaseName,
				id: instance.databaseId,
			}),
			ASSETS: bindings.assets(),
		},
	},
});
