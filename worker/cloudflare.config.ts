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
			DAILY_WRITE_BUDGET: bindings.text<string>("50000"),
			STORAGE_SOFT_BYTES: bindings.text<string>("400000000"),
			RETENTION_DAYS: bindings.text<string>("30"),
			ISSUE_RETENTION_DAYS: bindings.text<string>("90"),
			CLEANUP_MAX_ROWS: bindings.text<string>("5000"),
			AUTH_MODE: bindings.text<string>("access"),
			ACCESS_TEAM_DOMAIN: bindings.text<string>(instance.accessTeam),
			ACCESS_MCP_AUD: bindings.text<string>(instance.mcpAud),
			ACCESS_AUD: bindings.text<string>(instance.accessAud),
			// The recipient is the ALERT_EMAIL secret. Without it no mail is sent.
			...(instance.alertFrom && {
				ALERT_FROM: bindings.text<string>(instance.alertFrom),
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
