import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./server.mjs";

const fixtureToken = () => "synthetic.token.only";

async function connect(t, request, token = fixtureToken) {
  const server = createServer(token, request);
  const client = new Client({ name: "test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  t.after(() => Promise.all([client.close(), server.close()]));

  return (name, args = {}) => client.callTool({ name, arguments: args });
}

test("stdio handshake exposes only three reads and one explicit write", async (t) => {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["index.mjs"], cwd: import.meta.dirname }));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["get_issue", "list_issues", "list_projects", "resolve_issue"]);
  assert.deepEqual(tools.filter((tool) => !tool.annotations.readOnlyHint).map((tool) => tool.name), ["resolve_issue"]);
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
