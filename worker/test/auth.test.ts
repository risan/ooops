import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { BASE, DAY_MS, NOON, PASSWORD, adminRequest, call, login, resetAll, setNow } from "./helpers";

beforeEach(async () => {
  await resetAll();
});

describe("login", () => {
  it("fails with not configured when the password is missing or short", async () => {
    for (const password of ["", "fifteen-chars-x"]) {
      const response = await call(adminRequest("POST", "/api/login", { body: { password } }), { ...env, ADMIN_PASSWORD: password });

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "not configured" });
      expect(response.headers.get("Set-Cookie")).toBeNull();
    }
  });

  it("rejects a wrong password", async () => {
    const response = await call(adminRequest("POST", "/api/login", { body: { password: "wrong-password-0123456789" } }));

    expect(response.status).toBe(401);
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });

  it("rejects a bad body", async () => {
    const response = await call(adminRequest("POST", "/api/login", { body: { nope: true } }));

    expect(response.status).toBe(401);
  });

  it("reads at most 1 KB of login body", async () => {
    const response = await call(adminRequest("POST", "/api/login", { body: { password: PASSWORD, pad: "x".repeat(1100) } }));

    expect(response.status).toBe(413);
    expect(response.headers.get("Set-Cookie")).toBeNull();
  });

  it("answers a failed login body read with 400", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("client went away"));
      },
    });

    const response = await call(new Request(`${BASE}/api/login`, { method: "POST", headers: { Origin: BASE }, body: stream }));

    expect(response.status).toBe(400);
  });

  it("sets a strict session cookie for the right password", async () => {
    const response = await call(adminRequest("POST", "/api/login", { body: { password: PASSWORD } }));

    expect(response.status).toBe(200);
    const cookie = response.headers.get("Set-Cookie")!;
    expect(cookie).toMatch(/^fl_session=\d+\.[A-Za-z0-9_-]+;/);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Path=/api");
    expect(cookie).toContain(`Max-Age=${30 * 86400}`);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("needs the Worker's own Origin", async () => {
    for (const origin of [null, "https://evil.test", "http://faultline.test"]) {
      const response = await call(adminRequest("POST", "/api/login", { origin, body: { password: PASSWORD } }));

      expect(response.status).toBe(403);
    }
  });
});

describe("session", () => {
  it("opens admin routes with a valid cookie", async () => {
    const cookie = await login();

    const response = await call(adminRequest("GET", "/api/admin/me", { cookie }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("rejects requests without a cookie", async () => {
    expect((await call(adminRequest("GET", "/api/admin/me"))).status).toBe(401);
    expect((await call(adminRequest("GET", "/api/admin/projects"))).status).toBe(401);
  });

  it("rejects tampered and malformed cookies", async () => {
    const cookie = await login();
    const [name, value] = cookie.split("=") as [string, string];
    const [expires, mac] = value.split(".") as [string, string];
    const flipped = mac.slice(0, -1) + (mac.endsWith("A") ? "B" : "A");
    const candidates = [
      `${name}=${Number(expires) + 1000}.${mac}`,
      `${name}=${expires}.${flipped}`,
      `${name}=${expires}.`,
      `${name}=${expires}`,
      `${name}=garbage`,
      `${name}=${expires}.${mac}${mac}`,
    ];

    for (const candidate of candidates) {
      expect((await call(adminRequest("GET", "/api/admin/me", { cookie: candidate }))).status, candidate).toBe(401);
    }
  });

  it("expires after 30 days", async () => {
    const cookie = await login();

    setNow(NOON + 30 * DAY_MS - 1);
    expect((await call(adminRequest("GET", "/api/admin/me", { cookie }))).status).toBe(200);

    setNow(NOON + 30 * DAY_MS);
    expect((await call(adminRequest("GET", "/api/admin/me", { cookie }))).status).toBe(401);
  });

  it("ends when the password changes", async () => {
    const cookie = await login();

    const response = await call(adminRequest("GET", "/api/admin/me", { cookie }), { ...env, ADMIN_PASSWORD: "another-password-0123456789" });

    expect(response.status).toBe(401);
  });

  it("rejects every cookie when the password is not configured", async () => {
    const cookie = await login();

    expect((await call(adminRequest("GET", "/api/admin/me", { cookie }), { ...env, ADMIN_PASSWORD: "" })).status).toBe(401);
  });

  it("needs the Worker's own Origin on mutating admin routes", async () => {
    const cookie = await login();

    for (const method of ["POST", "PATCH", "DELETE"]) {
      for (const origin of [null, "https://evil.test"]) {
        const response = await call(adminRequest(method, "/api/admin/projects", { cookie, origin, body: {} }));
        expect(response.status, `${method} ${origin}`).toBe(403);
      }
    }

    const read = await call(adminRequest("GET", "/api/admin/me", { cookie, origin: null }));
    expect(read.status).toBe(200);
  });

  it("logs out by clearing the cookie on the same path", async () => {
    const response = await call(adminRequest("POST", "/api/logout"));

    expect(response.status).toBe(200);
    const cookie = response.headers.get("Set-Cookie")!;
    expect(cookie).toMatch(/^fl_session=;/);
    expect(cookie).toContain("Max-Age=0");
    expect(cookie).toContain("Path=/api");
  });
});
