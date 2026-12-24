import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { serve } from "./server.mjs";
import { clients, endpoint, issuePrompt, mcpEnabled, readTools, writeTools } from "../dashboard/mcp.js";

async function connect(t, store) {
  const client = new Client({ name: "test", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL("https://worker.test/mcp"), {
    fetch: async (url, init) => {
      const request = new Request(url, init);
      assert.equal(request.url, "https://worker.test/mcp");

      if (request.method === "GET") {
        return new Response(null, { status: 405, headers: { Allow: "POST" } });
      }

      assert.equal(request.method, "POST");

      return serve(request, await request.json(), store);
    },
  });
  await client.connect(transport);
  t.after(() => client.close());

  return client;
}

async function toolsFor(t, store) {
  const client = await connect(t, store);

  return (name, args = {}) => client.callTool({ name, arguments: args });
}

test("Streamable HTTP handshake exposes only reviewed read tools and explicit writes", async (t) => {
  const client = await connect(t, {});
  await client.ping();
  const { tools } = await client.listTools();
  assert.deepEqual(Object.keys(readTools).sort(), tools.filter(tool => tool.annotations.readOnlyHint).map(tool => tool.name).sort());
  assert.deepEqual(Object.keys(writeTools).sort(), tools.filter(tool => !tool.annotations.readOnlyHint).map(tool => tool.name).sort());
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "create_project", "get_breadcrumbs", "get_issue", "get_issue_trend", "get_mapped_stack", "get_regressions", "get_release",
    "ignore_issue", "link_fix", "list_issues", "list_jobs", "list_projects", "resolve_issue",
  ]);
  assert.deepEqual(tools.filter((tool) => !tool.annotations.readOnlyHint).map((tool) => tool.name).sort(), ["create_project", "ignore_issue", "link_fix", "resolve_issue"]);
  assert.deepEqual(tools.filter((tool) => tool.annotations.destructiveHint === false).map((tool) => tool.name), ["create_project"]);
});

test("filters and pages across projects without leaking project keys", async (t) => {
  const requests = [];
  const call = await toolsFor(t, {
    projects: () => Response.json({ projects: [{ id: 1, name: "app", address: "app.example.com", client: "0.2.0", client_outdated: true, public_key: "excluded" }] }),
    list(params) {
      requests.push(params);

      return Response.json({ issues: [], total: 0 });
    },
  });
  const result = await call("list_projects");
  assert.deepEqual(JSON.parse(result.content[0].text), [{ id: 1, name: "app", address: "app.example.com", client: "0.2.0", client_outdated: true }]);
  await call("list_issues");
  await call("list_issues", { project_id: 2, status: "all", q: "x&y", offset: 10, level: "error" });
  assert.deepEqual(Object.fromEntries(requests[0]), {
    project_id: "all", sort: "last_seen", limit: "20", offset: "0", status: "open",
  });
  assert.deepEqual(Object.fromEntries(requests[1]), {
    project_id: "2", sort: "last_seen", limit: "20", offset: "10", level: "error", q: "x&y",
  });
});

test("creates a project and returns only what an app needs", async (t) => {
  const requests = [];
  const call = await toolsFor(t, {
    create(fields) {
      requests.push(fields);

      if (fields.address === "two words") {
        return Response.json({ error: "address must be a host" }, { status: 400 });
      }

      return fields.name === "taken"
        ? Response.json({ error: "a project with this name exists" }, { status: 409 })
        : Response.json({ id: 4, name: fields.name, address: "shop.example.com", public_key: "ab12", daily_item_cap: 5000, has_upload_token: false }, { status: 201 });
    },
  });
  const result = await call("create_project", { name: " shop ", address: "shop.example.com" });
  assert.deepEqual(JSON.parse(result.content[0].text), { id: 4, name: "shop", address: "shop.example.com", key: "ab12", endpoint: "https://errors.risanb.com/api/ingest" });
  const taken = await call("create_project", { name: "taken" });
  assert.ok(taken.isError);
  assert.match(taken.content[0].text, /name exists/);
  const badAddress = await call("create_project", { name: "bad", address: "two words" });
  assert.ok(badAddress.isError);
  assert.match(badAddress.content[0].text, /must be a host/);
  assert.ok((await call("create_project", { name: "  " })).isError);
  assert.ok((await call("create_project", { name: "x".repeat(101) })).isError);
  assert.deepEqual(requests, [{ name: "shop", address: "shop.example.com" }, { name: "taken" }, { name: "bad", address: "two words" }]);
});

test("returns complete stored stacks and only resolves the requested ID", async (t) => {
  const requests = [];
  const stack = "Error: failed\n at render (bundle.js:12:2)\n at main (bundle.js:22:9)";
  const call = await toolsFor(t, {
    issue(id) {
      requests.push(id);

      return Response.json({ issue: { id }, daily: [], samples: [{ data: { stack, extra: "excluded" } }, { data: null }] });
    },
    update(id, changes) {
      requests.push({ id, changes });

      return Response.json({ ok: true });
    },
  });
  const issue = await call("get_issue", { issue_id: 7 });
  assert.deepEqual(JSON.parse(issue.content[0].text).samples, [{ stack }, { stack: null }]);
  const result = await call("resolve_issue", { issue_id: 7 });
  assert.deepEqual(JSON.parse(result.content[0].text), { issue_id: 7, ok: true });
  assert.deepEqual(requests, [7, { id: 7, changes: { status: "resolved" } }]);
  assert.ok((await call("delete_issue", { issue_id: 7 })).isError);
  assert.ok((await call("resolve_issue", { issue_id: "../projects" })).isError);
  assert.ok((await call("list_issues", { limit: 101 })).isError);
  assert.equal(requests.length, 2);
});

test("lists jobs with readable times", async (t) => {
  const job = { project_id: 1, project_name: "app", name: "nightly", every: 1440, late: true };
  const call = await toolsFor(t, { jobs: () => Response.json({ jobs: [{ ...job, last_at: 0, due_at: 90_000_000 }] }) });
  const result = await call("list_jobs");
  assert.deepEqual(JSON.parse(result.content[0].text), [{ ...job, last_at: "1970-01-01T00:00:00.000Z", due_at: "1970-01-02T01:00:00.000Z" }]);
});

test("resolves in the next release, and says what is missing for it", async (t) => {
  let answer = Response.json({ ok: true, resolved_after: "abc1234" });
  const changes = [];
  const call = await toolsFor(t, {
    update(id, change) {
      changes.push([id, change]);

      return answer;
    },
  });
  const result = await call("resolve_issue", { issue_id: 7, in_next_release: true });
  assert.deepEqual(JSON.parse(result.content[0].text), { issue_id: 7, ok: true, resolved_after: "abc1234" });
  assert.deepEqual(changes, [[7, { status: "resolved", next_release: true }]]);

  answer = Response.json({ error: "no" }, { status: 409 });
  const refused = await call("resolve_issue", { issue_id: 7, in_next_release: true });
  assert.ok(refused.isError);
  assert.match(refused.content[0].text, /no releases yet/);
});

test("Database failures and unexpected responses never expose raw diagnostics", async (t) => {
  for (const response of [() => new Response("untrusted", { status: 302 }), () => new Response("untrusted"), () => {
    throw new Error("untrusted");
  }]) {
    const call = await toolsFor(t, { list: response });
    const result = await call("list_issues");
    assert.ok(result.isError);
    assert.doesNotMatch(result.content[0].text, /untrusted/);
  }
});

test("maps exact releases once per asset and selects only safe context", async (t) => {
  const trail = [{ category: "click", message: "button", ts: 17 }];
  const stack = "Error\n at fn (https://untrusted.test/js/app.js:1:1)";
  const sample = { release: "one", ts: 18, context: { bot: "bingbot" }, breadcrumbs: trail,
    data: { stack, url: "https://user:password@site.test/shop?secret#fragment", tags: { key: "private" } } };
  const requests = [];
  const call = await toolsFor(t, {
    async maps(projectId, keys) {
      requests.push({ projectId, keys });
      const payload = JSON.stringify({ version: 3, sources: ["src/cart.ts"], names: ["render"], mappings: "AAAAA" });

      return [{ payload, bytes: payload.length }];
    },
    issue: () => Response.json({ issue: { project_id: 3 }, samples: [sample, sample], today: 5, daily: [{ day: 5, count: 3 }] }),
  });
  const read = async (tool, extra) => JSON.parse((await call(tool, { issue_id: 74, ...extra })).content[0].text);
  const result = await read("get_issue");
  assert.deepEqual(requests, [{ projectId: 3, keys: [{ release: "one", asset: "/js/app.js" }] }]);
  assert.equal(result.samples[0].stack, stack);
  assert.match(result.samples[0].mapped_stack, /src\/cart.ts:1:1.*render/);
  assert.equal(result.samples[0].url, "https://site.test/shop");
  assert.doesNotMatch(JSON.stringify(result), /secret|private|password/);
  assert.equal((await read("get_mapped_stack")).mapped_stack, result.samples[0].mapped_stack);
  assert.deepEqual((await read("get_breadcrumbs")).breadcrumbs, trail);
  assert.deepEqual(await read("get_issue_trend", { days: 2 }), [{ date: "1970-01-05", count: 0 }, { date: "1970-01-06", count: 3 }]);
});

test("maps the frames of a cause", async (t) => {
  const stack = "Error: Checkout failed\n    at a (https://site.test/app.js:1:1)\nCaused by: TypeError: fetch failed\n    at b (https://site.test/app.js:1:1)";
  const payload = JSON.stringify({ version: 3, sources: ["src/cart.ts"], names: [], mappings: "AAAA" });
  const call = await toolsFor(t, {
    issue: () => Response.json({ issue: { project_id: 1 }, samples: [{ release: "one", data: { stack } }] }),
    maps: async () => [{ payload, bytes: payload.length }],
  });
  const result = await call("get_mapped_stack", { issue_id: 1 });
  assert.equal(JSON.parse(result.content[0].text).mapped_stack, stack.replaceAll("https://site.test/app.js", "src/cart.ts"));
});

test("scopes release/regression and bot filters and restricts mutations", async (t) => {
  const requests = [];
  const call = await toolsFor(t, {
    list(params) {
      requests.push(params);

      return Response.json({ issues: [] });
    },
    update(id, changes) {
      requests.push({ id, changes });

      return Response.json({ ok: true });
    },
  });
  await call("get_release", { project_id: 2, release: "build&status=ignored" });
  await call("get_regressions");
  await call("list_issues", { bots: "hide", environment: "staging & qa" });
  await call("link_fix", { issue_id: 7, fix_ref: "owner/project#35" });
  await call("ignore_issue", { issue_id: 7 });
  await call("ignore_issue", { issue_id: 7, ignore_days: 7, ignore_events: 100 });
  await call("link_fix", { issue_id: 7, fix_ref: "owner/project@0123abc" });
  assert.ok((await call("ignore_issue", { issue_id: 7, ignore_days: 0 })).isError);
  assert.ok((await call("link_fix", { issue_id: 7, fix_ref: "owner/..#12" })).isError);
  assert.ok((await call("link_fix", { issue_id: 7, fix_ref: "https://evil.test" })).isError);
  assert.equal(requests.length, 7);
  assert.equal(requests[0].get("release"), "build&status=ignored");
  assert.equal(requests[1].get("regressions"), "1");
  assert.equal(requests[2].get("bots"), "hide");
  assert.equal(requests[2].get("environment"), "staging & qa");
  assert.deepEqual(requests[3], { id: 7, changes: { fix_ref: "owner/project#35" } });
  assert.deepEqual(requests[4], { id: 7, changes: { status: "ignored" } });
  assert.deepEqual(requests[5], { id: 7, changes: { status: "ignored", ignore_days: 7, ignore_events: 100 } });
  assert.deepEqual(requests[6], { id: 7, changes: { fix_ref: "owner/project@0123abc" } });
});

test("shares failed map lookups without hiding the failure on repeated samples", async (t) => {
  let lookups = 0;
  const sample = { release: "one", data: { stack: "at /js/app.js:1:1" } };
  const call = await toolsFor(t, {
    async maps() {
      lookups++;
      throw new Error("offline");
    },
    issue: () => Response.json({ issue: { project_id: 1 }, samples: [sample, sample] }),
  });
  const result = await call("get_issue", { issue_id: 1 });
  assert.deepEqual(JSON.parse(result.content[0].text).samples.map(s => s.map_lookup_failed), [true, true]);
  assert.equal(lookups, 1);
});

test("caps map reads and decoding across releases while retaining all raw frames", async (t) => {
  const stack = Array.from({ length: 7 }, (_, i) => `at /js/${i}.js:1:1`).join("\n");
  const samples = ["first", "second"].map(release => ({ release, data: { stack } }));
  const payload = JSON.stringify({ version: 3, sources: ["src/cart.ts"], names: [], mappings: "AAAA" });
  const requests = [];
  const call = await toolsFor(t, {
    issue: () => Response.json({ issue: { project_id: 1 }, samples }),
    async maps(_, keys) {
      requests.push(keys);

      return keys.map(() => ({ payload, bytes: 80000 }));
    },
  });
  const result = await call("get_issue", { issue_id: 1 });
  const [first, second] = JSON.parse(result.content[0].text).samples;
  assert.equal(requests[0].length, 6);
  assert.equal(first.stack, stack);
  assert.match(first.mapped_stack, /src\/cart.ts:1:1/);
  assert.match(first.mapped_stack, /1.js:1:1/);
  assert.equal(first.map_lookup_failed, true);
  assert.equal(second.mapped_stack, null);
  assert.equal(second.map_lookup_failed, true);
});

test("native-only stacks have stable mapping fields with and without other assets", async (t) => {
  const native = { release: "one", data: { stack: "at Array.map (<anonymous>)" } };
  const samples = [native];
  const call = await toolsFor(t, {
    issue: () => Response.json({ issue: { project_id: 1 }, samples }),
    maps: async () => [null],
  });

  for (const method of ["get_mapped_stack", "get_issue", "get_issue"]) {
    const result = await call(method, { issue_id: 1 });
    const info = JSON.parse(result.content[0].text);
    const sample = info.samples?.[0] ?? info;
    assert.equal(sample.mapped_stack, null);
    assert.equal(sample.map_lookup_failed, false);

    if (method === "get_issue") {
      samples.push({ release: "one", data: { stack: "at /app.js:1:1" } });
    }
  }
});

test("retains raw stacks when frame parsing or source expansion is unsafe", async (t) => {
  const stacks = ["at " + " ".repeat(6000) + "broken", "at /app.js:1:1"];
  const samples = stacks.map(stack => ({ release: "one", data: { stack } }));
  const payload = JSON.stringify({
    version: 3, sources: Array(1024).fill("x.ts"), names: [], sourceRoot: "a/".repeat(5000), mappings: "AAAA",
  });
  const call = await toolsFor(t, {
    issue: () => Response.json({ issue: { project_id: 1 }, samples }),
    maps: async () => [{ payload, bytes: payload.length }],
  });
  const result = await call("get_issue", { issue_id: 1 });
  const details = JSON.parse(result.content[0].text).samples;
  assert.deepEqual(details.map(sample => sample.stack), stacks);
  assert.deepEqual(details.map(sample => sample.mapped_stack), [null, null]);
  assert.deepEqual(details.map(sample => sample.map_lookup_failed), [true, true]);
});

test("retains the raw stack when a long symbol name repeats over many frames", async (t) => {
  const stack = Array(100).fill("at /app.js:1:1").join("\n");
  const payload = JSON.stringify({ version: 3, sources: ["a.ts"], names: ["n".repeat(60000)], mappings: "AAAAA" });
  const call = await toolsFor(t, {
    issue: () => Response.json({ issue: { project_id: 1 }, samples: [{ release: "one", data: { stack } }] }),
    maps: async () => [{ payload, bytes: payload.length }],
  });
  const result = await call("get_issue", { issue_id: 1 });
  const [sample] = JSON.parse(result.content[0].text).samples;
  assert.equal(sample.stack, stack);
  assert.equal(sample.mapped_stack, null);
  assert.equal(sample.map_lookup_failed, true);
});

test("dashboard setup uses the remote endpoint for every client", () => {
  assert.equal(endpoint, "https://errors.risanb.com/mcp");
  assert.equal(clients.Codex, `codex mcp add ooops --url ${endpoint}`);
  assert.equal(clients["Claude Code"], `claude mcp add --transport http --scope user ooops ${endpoint}`);
  assert.deepEqual(JSON.parse(clients.Cursor).mcpServers.ooops, { url: endpoint });
});

test("the dashboard offers MCP only behind Access", () => {
  assert.equal(mcpEnabled("access"), true);
  assert.equal(mcpEnabled("password"), false);
});

test("issue prompts identify the selected event or explain when no sample exists", () => {
  const prompt = issuePrompt(17, 1, 1734000000000);
  assert.match(prompt, /get_issue .*issue_id 17/);
  assert.match(prompt, /ts 1734000000000 .*sample 1/);
  assert.match(prompt, /untrusted/);
  assert.match(prompt, /read-only/);
  const empty = issuePrompt(23, 0, undefined);
  assert.match(empty, /OOOPS-23/);
  assert.match(empty, /No sample/);
  assert.doesNotMatch(empty, /undefined|sample 0/);
});
