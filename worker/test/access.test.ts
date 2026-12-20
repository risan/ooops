import { env } from "cloudflare:workers";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BASE, NOON, PASSWORD, adminRequest, call, createProject, ingestRequest, item, login, resetAll } from "./helpers";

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
