import { defineConfig } from "cf/config";
import { accountId } from "../instance.mjs";

// The project's homepage: static files only, no Worker code.
export default defineConfig({
	accountId,
	worker: {
		name: "ooops-site",
		compatibilityDate: "2026-12-16",
		domains: ["ooops.risanb.com"],
		// One public address, so that search engines see no duplicate.
		workersDev: false,
		assets: {
			notFoundHandling: "404-page",
		},
	},
});
