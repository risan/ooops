import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./server.mjs";
import { origin } from "../scripts/access.mjs";
import { clients, issuePrompt, login, readTools, writeTools } from "../dashboard/mcp.js";

const fixtureToken = () => "synthetic.token.only";

async function connect(t, request, token = fixtureToken) {
  const server = createServer(token, request);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  t.after(() => Promise.all([client.close(), server.close()]));

  return (name, args = {}) => client.callTool({ name, arguments: args });
}

test("stdio handshake exposes only reviewed read tools and explicit writes", async (t) => {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["index.mjs"], cwd: import.meta.dirname }));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(Object.keys(readTools).sort(), tools.filter(tool => tool.annotations.readOnlyHint).map(tool => tool.name).sort());
  assert.deepEqual(Object.keys(writeTools).sort(), tools.filter(tool => !tool.annotations.readOnlyHint).map(tool => tool.name).sort());
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "get_breadcrumbs", "get_issue", "get_issue_trend", "get_mapped_stack", "get_regressions", "get_release",
    "ignore_issue", "link_fix", "list_issues", "list_projects", "resolve_issue",
  ]);
  assert.deepEqual(tools.filter((tool) => !tool.annotations.readOnlyHint).map((tool) => tool.name).sort(), ["ignore_issue", "link_fix", "resolve_issue"]);
});

test("filters and pages across projects without leaking project keys", async (t) => {
  const requests = [];
  const call = await connect(t, (url, init) => {
    requests.push({ url: new URL(url), init });

    return Response.json(url.endsWith("projects")
      ? { projects: [{ id: 1, name: "app", public_key: "excluded" }] }
      : { issues: [], total: 0 });
  });
  const result = await call("list_projects");
  assert.deepEqual(JSON.parse(result.content[0].text), [{ id: 1, name: "app" }]);
  await call("list_issues");
  await call("list_issues", { project_id: 2, status: "all", q: "x&y", offset: 10, level: "error" });
  assert.deepEqual(Object.fromEntries(requests[1].url.searchParams), {
    project_id: "all", sort: "last_seen", limit: "20", offset: "0", status: "open",
  });
  assert.deepEqual(Object.fromEntries(requests[2].url.searchParams), {
    project_id: "2", sort: "last_seen", limit: "20", offset: "10", level: "error", q: "x&y",
  });
  assert.equal(requests[2].init.method, "GET");
  assert.equal(requests[2].init.headers.Cookie, "CF_Authorization=" + fixtureToken());
});

test("returns complete stored stacks and only resolves the requested ID", async (t) => {
  const requests = [];
  const stack = "Error: failed\n at render (bundle.js:12:2)\n at main (bundle.js:22:9)";
  const call = await connect(t, (url, init) => {
    requests.push({ url, init });

    return Response.json(init.method === "GET"
      ? { issue: { id: 7 }, daily: [], samples: [{ data: { stack, extra: "excluded" } }, { data: null }] }
      : { ok: true });
  });
  const issue = await call("get_issue", { issue_id: 7 });
  assert.deepEqual(JSON.parse(issue.content[0].text).samples, [{ stack }, { stack: null }]);
  const result = await call("resolve_issue", { issue_id: 7 });
  assert.deepEqual(JSON.parse(result.content[0].text), { issue_id: 7, ok: true });
  const { url, init } = requests[1];
  assert.equal(url, "https://errors.risanb.com/api/admin/issues/7");
  assert.equal(init.method, "PATCH");
  assert.equal(init.redirect, "manual");
  assert.equal(init.headers.Origin, new URL(url).origin);
  assert.deepEqual(JSON.parse(init.body), { status: "resolved" });
  assert.ok((await call("resolve_issue", { issue_id: "../projects" })).isError);
  assert.ok((await call("list_issues", { limit: 101 })).isError);
  assert.equal(requests.length, 2);
});

test("Access failures and unexpected responses never expose raw diagnostics", async (t) => {
  for (const response of [() => new Response("untrusted", { status: 302 }), () => new Response("untrusted"), () => {
    throw new Error("untrusted");
  }]) {
    const call = await connect(t, response);
    const result = await call("list_issues");
    assert.ok(result.isError);
    assert.doesNotMatch(result.content[0].text, /untrusted/);
  }

  let sent = false;
  const call = await connect(t, () => {
    sent = true;
  }, () => "");
  assert.ok((await call("resolve_issue", { issue_id: 1 })).isError);
  assert.equal(sent, false);
});

test("maps exact releases on the fixed admin origin and selects only safe context", async (t) => {
  const trail = [{ category: "click", message: "button", ts: 17 }];
  const stack = "Error\n at fn (https://untrusted.test/js/app.js:1:1)";
  const sample = { release: "one", ts: 18, context: { bot: "bingbot" }, breadcrumbs: trail,
    data: { stack, url: "https://user:password@site.test/shop?secret#fragment", tags: { key: "private" } } };
  const requests = [];
  const call = await connect(t, (url, init) => {
    requests.push({ url, init });

    if (url.endsWith("/source-maps")) {
      return Response.json({ map: JSON.stringify({ version: 3, sources: ["src/cart.ts"], names: ["render"], mappings: "AAAAA" }) });
    }

    return Response.json({ issue: { project_id: 3 }, samples: [sample, sample], today: 5, daily: [{ day: 5, count: 3 }] });
  });
  const read = async (tool, extra) => JSON.parse((await call(tool, { issue_id: 74, ...extra })).content[0].text);
  const result = await read("get_issue");
  assert.equal(requests.length, 2);
  assert.equal(requests[1].url, "https://errors.risanb.com/api/admin/source-maps");
  assert.equal(requests[1].init.method, "POST");
  assert.equal(requests[1].init.redirect, "manual");
  assert.deepEqual(JSON.parse(requests[1].init.body), { project_id: 3, release: "one", asset: "/js/app.js" });
  assert.equal(result.samples[0].stack, stack);
  assert.match(result.samples[0].mapped_stack, /src\/cart.ts:1:1.*render/);
  assert.equal(result.samples[0].url, "https://site.test/shop");
  assert.doesNotMatch(JSON.stringify(result), /secret|private|password/);
  assert.equal((await read("get_mapped_stack")).mapped_stack, result.samples[0].mapped_stack);
  assert.deepEqual((await read("get_breadcrumbs")).breadcrumbs, trail);
  assert.deepEqual(await read("get_issue_trend", { days: 2 }), [{ date: "1970-01-05", count: 0 }, { date: "1970-01-06", count: 3 }]);
});

test("scopes release/regression and bot filters and restricts mutations", async (t) => {
  const requests = [];
  const call = await connect(t, (url, init) => {
    requests.push({ url: new URL(url), init });

    return Response.json({ ok: true });
  });
  await call("get_release", { project_id: 2, release: "build&status=ignored" });
  await call("get_regressions");
  await call("list_issues", { bots: "hide" });
  await call("link_fix", { issue_id: 7, fix_ref: "owner/project#35" });
  await call("ignore_issue", { issue_id: 7 });
  assert.ok((await call("link_fix", { issue_id: 7, fix_ref: "https://evil.test" })).isError);
  assert.equal(requests.length, 5);
  assert.equal(requests[0].url.searchParams.get("release"), "build&status=ignored");
  assert.equal(requests[1].url.searchParams.get("regressions"), "1");
  assert.equal(requests[2].url.searchParams.get("bots"), "hide");
  assert.deepEqual(JSON.parse(requests[3].init.body), { fix_ref: "owner/project#35" });
  assert.deepEqual(JSON.parse(requests[4].init.body), { status: "ignored" });
});

test("shares failed map lookups without hiding the failure on repeated samples", async (t) => {
  let lookups = 0;
  const call = await connect(t, (url) => {
    if (url.endsWith("source-maps")) {
      lookups++;
      throw new Error("offline");
    }

    const sample = { release: "one", data: { stack: "at /js/app.js:1:1" } };

    return Response.json({ issue: { project_id: 1 }, samples: [sample, sample] });
  });
  const result = await call("get_issue", { issue_id: 1 });
  assert.deepEqual(JSON.parse(result.content[0].text).samples.map(s => s.map_lookup_failed), [true, true]);
  assert.equal(lookups, 1);
});

test("dashboard setup points to the same Access application and stdio entry point", () => {
  assert.equal(login, "cloudflared access login --quiet " + origin);
  assert.equal(clients.Codex, 'codex mcp add ooops -- node "$PWD/mcp/index.mjs"');
  assert.equal(clients["Claude Code"], 'claude mcp add --transport stdio --scope user ooops -- node "$PWD/mcp/index.mjs"');
  assert.deepEqual(JSON.parse(clients.Cursor).mcpServers.ooops, {
    type: "stdio", command: "node", args: ["/path/to/ooops/mcp/index.mjs"],
  });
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
