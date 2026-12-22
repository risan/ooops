import { createRemoteJWKSet, jwtVerify } from "jose";
import { clock } from "./budget";
import { json, readLimitedBody } from "./http";

const COOKIE_NAME = "snag_session";
const SESSION_SECONDS = 30 * 86_400;
const MIN_PASSWORD_LENGTH = 16;
const FAILED_LOGIN_DELAY_MS = 250;
const MAC_BYTES = 32;
const MAX_LOGIN_BODY_BYTES = 1024;
const encoder = new TextEncoder();

let accessKeys: { issuer: string; keys: ReturnType<typeof createRemoteJWKSet> } | undefined;

export function authMode(request: Request, env: Env): "access" | "password" {
  const hostname = new URL(request.url).hostname;
  const local = hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname);

  if (env.AUTH_MODE === "password" && local) {
    return "password";
  }

  return "access";
}

export async function verifyAccess(request: Request, env: Env, audience: string | undefined): Promise<"unconfigured" | "unauthorized" | "ok"> {
  if (env.AUTH_MODE !== undefined && env.AUTH_MODE !== "access") {
    return "unconfigured";
  }

  if (
    typeof env.ACCESS_TEAM_DOMAIN !== "string" ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(env.ACCESS_TEAM_DOMAIN) ||
    typeof env.ACCESS_AUD !== "string" ||
    env.ACCESS_AUD.length === 0 ||
    env.ACCESS_AUD.trim() !== env.ACCESS_AUD ||
    typeof audience !== "string" ||
    !audience ||
    audience.trim() !== audience
  ) {
    return "unconfigured";
  }

  const assertion = request.headers.get("Cf-Access-Jwt-Assertion");

  if (!assertion) {
    return "unauthorized";
  }

  try {
    const issuer = `https://${env.ACCESS_TEAM_DOMAIN}`;

    if (!accessKeys || accessKeys.issuer !== issuer) {
      accessKeys = { issuer, keys: createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`)) };
    }

    const { payload } = await jwtVerify(assertion, accessKeys.keys, {
      algorithms: ["RS256"],
      issuer,
      audience,
      requiredClaims: ["exp", "iat", "sub", "email", "type"],
      currentDate: new Date(clock.now()),
    });

    return (
      (payload.aud === audience || (Array.isArray(payload.aud) && payload.aud.length === 1 && payload.aud[0] === audience)) &&
      payload.type === "app" &&
      typeof payload.sub === "string" &&
      payload.sub.trim().length > 0 &&
      typeof payload.email === "string" &&
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(payload.email) &&
      typeof payload.iat === "number" &&
      Number.isFinite(payload.iat) &&
      payload.iat <= Math.floor(clock.now() / 1000) &&
      typeof payload.exp === "number" &&
      Number.isFinite(payload.exp) &&
      payload.exp > payload.iat
    ) ? "ok" : "unauthorized";
  } catch {
    return "unauthorized";
  }
}

function passwordConfigured(env: Env): env is Env & { ADMIN_PASSWORD: string } {
  return typeof env.ADMIN_PASSWORD === "string" && env.ADMIN_PASSWORD.length >= MIN_PASSWORD_LENGTH;
}

async function hmac(keyBytes: Uint8Array, message: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);

  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}

// The session key comes from the password, so changing the password ends
// every session.
async function sessionMac(password: string, expires: number): Promise<Uint8Array> {
  const sessionKey = await hmac(encoder.encode(password), "snag-session-v1");

  return hmac(sessionKey, String(expires));
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) {
    return null;
  }

  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));

    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function readCookie(request: Request): string | null {
  const header = request.headers.get("Cookie") ?? "";

  for (const part of header.split(";")) {
    const [name, ...rest] = part.trim().split("=");

    if (name === COOKIE_NAME) {
      return rest.join("=");
    }
  }

  return null;
}

export function sameOrigin(request: Request): boolean {
  return request.headers.get("Origin") === new URL(request.url).origin;
}

export async function hasSession(request: Request, env: Env): Promise<boolean> {
  if (authMode(request, env) !== "password") {
    return (await verifyAccess(request, env, env.ACCESS_AUD)) === "ok";
  }

  if (!passwordConfigured(env)) {
    return false;
  }

  const value = readCookie(request);

  if (!value) {
    return false;
  }

  const match = /^(\d{1,16})\.([A-Za-z0-9_-]+)$/.exec(value);

  if (!match) {
    return false;
  }

  const expires = Number(match[1]);

  if (expires <= clock.now()) {
    return false;
  }

  const given = fromBase64Url(match[2]!);

  if (!given || given.byteLength !== MAC_BYTES) {
    return false;
  }

  const expected = await sessionMac(env.ADMIN_PASSWORD, expires);

  return crypto.subtle.timingSafeEqual(given, expected);
}

// Both sides go through an HMAC first so the comparison runs on
// equal-length digests and leaks nothing about the password length.
async function passwordMatches(given: string, expected: string): Promise<boolean> {
  const key = encoder.encode("snag-password-compare");
  const [a, b] = await Promise.all([hmac(key, given), hmac(key, expected)]);

  return crypto.subtle.timingSafeEqual(a, b);
}

export async function handleLogin(request: Request, env: Env): Promise<Response> {
  if (authMode(request, env) !== "password") {
    return json({ error: "not found" }, 404);
  }

  if (request.method !== "POST") {
    return json({ error: "method not allowed" }, 405);
  }

  if (!sameOrigin(request)) {
    return json({ error: "forbidden" }, 403);
  }

  if (!passwordConfigured(env)) {
    return json({ error: "not configured" }, 503);
  }

  let text: string | null;

  try {
    text = await readLimitedBody(request, MAX_LOGIN_BODY_BYTES);
  } catch {
    return json({ error: "could not read body" }, 400);
  }

  if (text === null) {
    return json({ error: "body too large" }, 413);
  }

  let password: unknown;

  try {
    password = (JSON.parse(text) as { password?: unknown } | null)?.password;
  } catch {
    password = undefined;
  }

  if (typeof password !== "string" || !(await passwordMatches(password, env.ADMIN_PASSWORD))) {
    await scheduler.wait(FAILED_LOGIN_DELAY_MS);

    return json({ error: "invalid password" }, 401);
  }

  const expires = clock.now() + SESSION_SECONDS * 1000;
  const mac = await sessionMac(env.ADMIN_PASSWORD, expires);
  const response = json({ ok: true });
  response.headers.set(
    "Set-Cookie",
    `${COOKIE_NAME}=${expires}.${toBase64Url(mac)}; HttpOnly; Secure; SameSite=Strict; Path=/api; Max-Age=${SESSION_SECONDS}`,
  );

  return response;
}

export function handleLogout(request: Request, env: Env): Response {
  if (authMode(request, env) !== "password") {
    return json({ error: "not found" }, 404);
  }

  if (request.method !== "POST") {
    return json({ error: "method not allowed" }, 405);
  }

  if (!sameOrigin(request)) {
    return json({ error: "forbidden" }, 403);
  }

  const response = json({ ok: true });
  response.headers.set("Set-Cookie", `${COOKIE_NAME}=; HttpOnly; Secure; SameSite=Strict; Path=/api; Max-Age=0`);

  return response;
}
