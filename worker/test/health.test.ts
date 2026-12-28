import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("scaffold", () => {
  it("answers the health route", async () => {
    const response = await exports.default!.fetch("https://snag.test/api/health");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("creates every table", async () => {
    const { results } = await env.DB.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'd1_%' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    ).all<{ name: string }>();

    expect(results.map((row) => row.name)).toEqual(["cleanup_state", "issue_daily", "issues", "jobs", "projects", "samples", "source_maps", "usage_daily"]);
  });
});
