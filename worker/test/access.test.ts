import { env } from "cloudflare:workers";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BASE, NOON, PASSWORD, adminRequest, call, countingEnv, createProject, ingestRequest, item, login, resetAll } from "./helpers";

const TEAM = "snag-tests.cloudflareaccess.com";
const ISSUER = `https://${TEAM}`;
const AUDIENCE = "snag-admin-test-audience";
const PRODUCTION = "https://snag.example.com";
const NOW = Math.floor(NOON / 1000);

function accessEnv(overrides: Record<string, unknown> = {}): Env {
  return { ...env, AUTH_MODE: "access", ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUDIENCE, ...overrides } as Env;
}

let signingKey: CryptoKey;
let otherKey: CryptoKey;
let jwks: { keys: Record<string, unknown>[] };

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  signingKey = pair.privateKey;
  otherKey = (await generateKeyPair("RS256")).privateKey;
  jwks = { keys: [{ ...await exportJWK(pair.publicKey), kid: "access-test", alg: "RS256", use: "sig" }] };
});

beforeEach(async () => {
  await resetAll();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    expect(String(input)).toBe(`${ISSUER}/cdn-cgi/access/certs`);

    return Response.json(jwks);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function token(overrides: JWTPayload = {}, key = signingKey): Promise<string> {
  return new SignJWT({
    iss: ISSUER,
    aud: AUDIENCE,
    sub: "human-user-id",
    email: "owner@example.com",
    type: "app",
    iat: NOW - 60,
    exp: NOW + 3600,
    ...overrides,
  }).setProtectedHeader({ alg: "RS256", kid: "access-test" }).sign(key);
}

function accessRequest(method = "GET", path = "/api/admin/me", assertion?: string, origin: string | null = PRODUCTION): Request {
  const headers = new Headers();

  if (assertion !== undefined) {
    headers.set("Cf-Access-Jwt-Assertion", assertion);
  }

  if (origin !== null) {
    headers.set("Origin", origin);
  }

  return new Request(`${PRODUCTION}${path}`, { method, headers });
}

describe("Cloudflare Access authentication", () => {
  it("accepts a signed human application assertion with the configured issuer and audience", async () => {
    const response = await call(accessRequest("GET", "/api/admin/me", await token()), accessEnv());

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });

  it("rejects absent and malformed assertions", async () => {
    for (const assertion of [undefined, "", "not-a-jwt", "a.b.c"]) {
      const response = await call(accessRequest("GET", "/api/admin/me", assertion), accessEnv());

      expect(response.status).toBe(401);
    }
  });

  it("rejects signed assertions with invalid claims", async () => {
    const invalid: JWTPayload[] = [
      { iss: "https://other.cloudflareaccess.com" },
      { aud: "another-application" },
      { exp: NOW - 1 },
      { exp: undefined },
      { iat: undefined },
      { iat: NOW + 600 },
      { type: "service" },
      { type: undefined },
      { email: undefined },
      { email: "" },
      { email: "not-an-email" },
      { sub: undefined },
      { sub: "" },
    ];

    for (const claims of invalid) {
      const response = await call(accessRequest("GET", "/api/admin/me", await token(claims)), accessEnv());

      expect(response.status, JSON.stringify(claims)).toBe(401);
    }
  });

  it("rejects an assertion signed with an unrelated key", async () => {
    const response = await call(accessRequest("GET", "/api/admin/me", await token({}, otherKey)), accessEnv());

    expect(response.status).toBe(401);
  });

  it("fails closed when Access configuration is absent or invalid", async () => {
    const assertion = await token();
    const invalid = [
      { ACCESS_TEAM_DOMAIN: "" },
      { ACCESS_TEAM_DOMAIN: undefined },
      { ACCESS_TEAM_DOMAIN: "https://snag-tests.cloudflareaccess.com" },
      { ACCESS_TEAM_DOMAIN: "snag-tests.cloudflareaccess.com/path" },
      { ACCESS_TEAM_DOMAIN: "example.com" },
      { ACCESS_AUD: "" },
      { ACCESS_AUD: undefined },
    ];

    for (const overrides of invalid) {
      const response = await call(accessRequest("GET", "/api/admin/me", assertion), accessEnv(overrides));

      expect(response.status, JSON.stringify(overrides)).toBe(401);
    }
  });

  it("keeps same-origin checks for mutations after Access validation", async () => {
    const assertion = await token();

    for (const method of ["POST", "PATCH", "DELETE"]) {
      for (const origin of [null, "https://evil.example.com"]) {
        const response = await call(accessRequest(method, "/api/admin/projects", assertion, origin), accessEnv());

        expect(response.status, `${method} ${origin}`).toBe(403);
      }
    }

    const headers = { "Cf-Access-Jwt-Assertion": assertion, Origin: PRODUCTION, "Content-Type": "application/json" };
    const response = await call(new Request(`${PRODUCTION}/api/admin/projects`, {
      method: "POST", headers, body: JSON.stringify({ name: "access-project" }),
    }), accessEnv());

    expect(response.status).toBe(201);
  });

  it("never falls back to identity headers, an Access cookie, a password or a legacy session", async () => {
    const cookie = await login();
    const assertion = await token();
    const request = accessRequest();
    request.headers.set("Cookie", `${cookie}; CF_Authorization=${assertion}`);
    request.headers.set("Cf-Access-Authenticated-User-Email", "owner@example.com");
    request.headers.set("Authorization", `Bearer ${PASSWORD}`);

    expect((await call(request, accessEnv())).status).toBe(401);
    request.headers.set("Cf-Access-Jwt-Assertion", "malformed");
    expect((await call(request, accessEnv())).status).toBe(401);
  });

  it("defaults to Access even when a legacy password and session exist", async () => {
    const cookie = await login();
    const defaultEnv = accessEnv({ AUTH_MODE: undefined });

    expect((await call(adminRequest("GET", "/api/admin/me", { cookie }), defaultEnv)).status).toBe(401);
    expect((await call(accessRequest("GET", "/api/admin/me", await token()), defaultEnv)).status).toBe(200);
  });

  it("leaves health and key-authenticated ingest public when Access is unconfigured", async () => {
    const project = await createProject("public-ingest");
    const unconfigured = { ...accessEnv(), ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" };
    const response = await call(new Request(`${PRODUCTION}/api/health`), unconfigured);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    const ingest = new Request(ingestRequest(project.key, { items: [item()] }), { headers: { Origin: "https://sender.example.com" } });
    const ingested = await call(ingest, unconfigured);

    expect(ingested.status).toBe(202);
    expect(ingested.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect((await call(new Request(`${PRODUCTION}/api/ingest`, { method: "OPTIONS" }), unconfigured)).status).toBe(204);
  });

  it("does not route trailing slashes or children of public endpoints", async () => {
    for (const path of ["/api/health/", "/api/health/child", "/api/ingest/", "/api/ingest/child"]) {
      for (const method of ["GET", "POST", "OPTIONS"]) {
        const response = await call(accessRequest(method, path), accessEnv());

        expect(response.status, `${method} ${path}`).toBe(404);
      }
    }
  });

  it("does not expose password login or logout in Access mode", async () => {
    for (const path of ["/api/login", "/api/logout"]) {
      for (const method of ["GET", "POST"]) {
        const response = await call(accessRequest(method, path), accessEnv());

        expect(response.status).toBe(404);
        expect(response.headers.get("Set-Cookie")).toBeNull();
      }
    }
  });
});

describe("explicit local password mode", () => {
  it("reports the effective mode without credentials", async () => {
    const local = await call(new Request(`${BASE}/api/auth`));
    const access = await call(accessRequest("GET", "/api/auth"), accessEnv());
    const defaultMode = await call(accessRequest("GET", "/api/auth"), accessEnv({ AUTH_MODE: undefined }));
    const remotePassword = await call(accessRequest("GET", "/api/auth"));

    expect(await local.json()).toEqual({ mode: "password" });
    expect(await access.json()).toEqual({ mode: "access" });
    expect(await defaultMode.json()).toEqual({ mode: "access" });
    expect(await remotePassword.json()).toEqual({ mode: "access" });
    expect((await call(new Request(`${BASE}/api/auth`, { method: "POST" }))).status).toBe(405);
  });

  it("rejects legacy sessions and password endpoints on non-loopback hosts", async () => {
    const cookie = await login();

    for (const host of ["snag.example.com", "localhost.example.com", "127.0.0.1.example.com", "192.168.1.1"]) {
      const origin = `https://${host}`;
      const headers = { Origin: origin, Cookie: cookie, "Content-Type": "application/json" };
      const session = await call(new Request(`${origin}/api/admin/me`, { headers }));
      const response = await call(new Request(`${origin}/api/login`, {
        method: "POST", headers, body: JSON.stringify({ password: PASSWORD }),
      }));

      expect(session.status, host).toBe(401);
      expect(response.status, host).toBe(404);
      expect((await call(new Request(`${origin}/api/logout`, { method: "POST", headers }))).status, host).toBe(404);
    }
  });

  it("allows explicit password mode on loopback addresses", async () => {
    for (const origin of ["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787"]) {
      const response = await call(new Request(`${origin}/api/login`, {
        method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ password: PASSWORD }),
      }));

      expect(response.status, origin).toBe(200);
      expect(response.headers.get("Set-Cookie")).toContain("snag_session=");
    }
  });

  it("fails closed for unrecognized auth modes", async () => {
    const cookie = await login();
    const response = await call(adminRequest("GET", "/api/admin/me", { cookie }), { ...env, AUTH_MODE: "unknown" });

    expect(response.status).toBe(401);
  });
});

describe("remote MCP", () => {
  const endpoint = "https://errors.risanb.com/mcp";
  const audience = "test-only-mcp";
  const config = () => accessEnv({ ACCESS_MCP_AUD: audience });
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };

  function request(assertion: string, body: unknown = ping, headers: Record<string, string> = {}) {
    return new Request(endpoint, {
      method: "POST",
      headers: {
        "Cf-Access-Jwt-Assertion": assertion,
        "Content-Type": "application/json; charset=utf-8",
        Accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }

  it("requires a distinct signed MCP human audience and keeps dashboard access separate", async () => {
    const assertion = await token({ aud: [audience] });
    const both = await token({ aud: [audience, AUDIENCE] });

    for (const invalid of ["", await token(), both, await token({ aud: audience, type: "service" }), await token({ aud: audience, exp: NOW - 1 })]) {
      const response = await call(request(invalid, ping, { Authorization: "Bearer fake", Cookie: await login() }), config());
      expect(response.status).toBe(401);
      expect(response.headers.get("Cache-Control")).toContain("no-store");
    }

    for (const invalid of [assertion, both]) {
      expect((await call(accessRequest("GET", "/api/admin/me", invalid), config())).status).toBe(401);
    }

    for (const badConfig of [{ ACCESS_MCP_AUD: undefined }, { ACCESS_MCP_AUD: AUDIENCE }, { ACCESS_AUD: "" }, { AUTH_MODE: "password" }]) {
      expect((await call(request(assertion), { ...config(), ...badConfig })).status).toBe(503);
    }

    const response = await call(request(assertion), config());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.has("Access-Control-Allow-Origin")).toBe(false);
    expect(response.headers.has("Mcp-Session-Id")).toBe(false);
  });

  it("negotiates a stateless connection and discovers the tools in the Worker runtime", async () => {
    const assertion = await token({ aud: audience });
    const params = {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    };
    const init = await call(request(assertion, { ...ping, method: "initialize", params }), config());
    expect(await init.json()).toMatchObject({ result: { serverInfo: { name: "ooops" }, protocolVersion: params.protocolVersion } });
    const ready = await call(request(assertion, { jsonrpc: "2.0", method: "notifications/initialized" }), config());
    expect(ready.status).toBe(202);
    const list = await call(request(assertion, { ...ping, method: "tools/list" }), config());
    const data = await list.json<{ result: { tools: unknown[] } }>();
    expect(data.result.tools).toHaveLength(13);
  });

  it("creates a project that can receive errors, once per name", async () => {
    const assertion = await token({ aud: audience });
    const create = async (target: Env = config()) => {
      const response = await call(request(assertion, { ...ping, method: "tools/call", params: { name: "create_project", arguments: { name: "from-agent", address: `https://agent.example.com/?q=${"x".repeat(1000)}` } } }), target);

      return (await response.json<{ result: { isError?: boolean; content: { text: string }[] } }>()).result;
    };
    const rows = () => env.DB.prepare("SELECT coalesce(sum(rows_written), 0) AS n FROM usage_daily").first<number>("n");
    const before = await rows();
    const counted = countingEnv(config());
    const created = JSON.parse((await create(counted)).content[0]!.text);
    expect((await rows())! - before!).toBeGreaterThanOrEqual(counted.rowsWritten());
    expect(created).toEqual({ id: expect.any(Number), name: "from-agent", address: "agent.example.com", key: expect.stringMatching(/^[0-9a-f]{32}$/), endpoint: "https://errors.risanb.com/api/ingest" });
    const row = await env.DB.prepare("SELECT name, public_key, upload_token_hash FROM projects WHERE id = ?").bind(created.id).first();
    expect(row).toEqual({ name: "from-agent", public_key: created.key, upload_token_hash: null });
    // Without the count of its writes, there must be no project either.
    await env.DB.prepare("DELETE FROM projects WHERE id = ?").bind(created.id).run();
    await env.DB.prepare("CREATE TRIGGER no_usage BEFORE INSERT ON usage_daily BEGIN SELECT RAISE(ABORT, 'private detail'); END").run();
    const failed = await create();
    await env.DB.prepare("DROP TRIGGER no_usage").run();
    expect(failed.isError).toBe(true);
    expect(failed.content[0]!.text).not.toContain("private");
    expect(await env.DB.prepare("SELECT count(*) AS n FROM projects WHERE name = 'from-agent'").first("n")).toBe(0);
    expect((await create()).isError).toBeUndefined();
    const again = await create();
    expect(again.isError).toBe(true);
    expect(again.content[0]!.text).toMatch(/name exists/);
  });

  it("rejects browser cross-origin requests and unexpected paths or hosts", async () => {
    const assertion = await token({ aud: audience });

    for (const origin of ["", "null", "https://sibling.risanb.com", "https://other.test"]) {
      expect((await call(request(assertion, ping, { Origin: origin }), config())).status).toBe(403);
    }

    for (const site of ["same-site", "cross-site", "none"]) {
      expect((await call(request(assertion, ping, { "Sec-Fetch-Site": site }), config())).status).toBe(403);
    }

    const headers = { Origin: new URL(endpoint).origin, "Sec-Fetch-Site": "same-origin" };
    expect((await call(request(assertion, ping, headers), config())).status).toBe(200);
    expect((await call(new Request("https://other.test/mcp", request(assertion)), config())).status).toBe(403);
    expect((await call(new Request(endpoint + "/", request(assertion)), config())).status).toBe(404);
  });

  it("rejects unsupported methods, media types, batches and oversized messages", async () => {
    const assertion = await token({ aud: audience });

    for (const method of ["GET", "DELETE", "HEAD", "OPTIONS", "PUT", "PATCH"]) {
      const response = await call(new Request(endpoint, { method, headers: { "Cf-Access-Jwt-Assertion": assertion } }), config());
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("POST");
    }

    expect((await call(request(assertion, ping, { "Content-Type": "text/plain" }), config())).status).toBe(415);
    expect((await call(request(assertion, ping, { Accept: "application/json" }), config())).status).toBe(406);
    expect((await call(request(assertion, { ...ping, params: { text: "a".repeat(65536) } }), config())).status).toBe(413);

    for (const body of [[ping], null, "string", {}, [ping, ping]]) {
      expect((await call(request(assertion, body), config())).status).toBe(400);
    }
  });

  it("runs the scoped tools against local D1 and only exposes approved mutations", async () => {
    const assertion = await token({ aud: audience });
    const { id, key } = await createProject("demo");
    const sample = { stack: "at /app.js:1:1", url: "https://shop.test/catalog?private=1" };
    await call(ingestRequest(key, { items: [item({ sample })], release: "v1" }), config());
    const tool = async (name: string, args: object = {}) => {
      const response = await call(request(assertion, { ...ping, method: "tools/call", params: { name, arguments: args } }), config());
      const { result } = await response.json<{ result: { content: { text: string }[] } }>();

      return JSON.parse(result.content[0]!.text);
    };

    await env.DB.prepare("UPDATE projects SET address = 'demo.example.com' WHERE id = ?").bind(id).run();
    expect(await tool("list_projects")).toEqual([{ id, name: "demo", address: "demo.example.com", client: null, client_outdated: false }]);
    const issue = (await tool("list_issues")).issues[0];
    const args = { issue_id: issue.id };
    const insert = env.DB.prepare("INSERT INTO source_maps (project_id,release,asset,created_at,bytes,payload) VALUES (?, 'v1', '/app.js', ?, ?, ?)");
    const map = JSON.stringify({ version: 3, file: "app.js", names: [], sources: ["app.ts"], mappings: "AAAA" });
    await insert.bind(id, NOON, map.length, map).run();
    expect((await tool("get_issue", args)).samples[0]).toMatchObject({ mapped_stack: "at app.ts:1:1", url: "https://shop.test/catalog" });
    await env.DB.prepare("UPDATE source_maps SET bytes = 1500000").run();
    expect(await tool("get_mapped_stack", args)).toMatchObject({ stack: sample.stack, mapped_stack: null, map_lookup_failed: true });
    expect(await tool("link_fix", { ...args, fix_ref: "abc1234" })).toMatchObject({ ok: true });
    await tool("resolve_issue", args);
    expect((await tool("get_issue", args)).issue).toMatchObject({ status: "resolved", fix_ref: "abc1234" });
    await tool("ignore_issue", args);
    expect((await tool("get_issue", args)).issue.status).toBe("ignored");
  });
});
