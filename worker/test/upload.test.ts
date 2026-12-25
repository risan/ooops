import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BASE, adminRequest, call, countingEnv, createProject, ingest, ingestRequest, item, login, resetAll } from "./helpers";
import { runCleanup } from "../src/cleanup";

const PATH = "/api/source-maps";
const map = { version: 3, sources: ["src/app.ts"], names: [], mappings: "AAAA", file: "app.js" };
const body = { release: "abc", asset: "/js/app.js", map };
const UNKNOWN = "ooops_" + "0".repeat(64);

let cookie: string;

beforeEach(async () => {
  await resetAll();
  cookie = await login();
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function patch(id: number, change: unknown) {
  const response = await call(adminRequest("PATCH", `/api/admin/projects/${id}`, { cookie, body: change }));

  return { response, text: await response.clone().text(), data: await response.json<Record<string, unknown>>() };
}

async function newToken(id: number): Promise<string> {
  return (await patch(id, { rotate_upload_token: true })).data.upload_token as string;
}

function put(token: string | null, content: BodyInit | object = body, method = "PUT", path = PATH): Request {
  const headers = new Headers({ "Content-Type": "application/json" });

  if (token !== null) {
    headers.set("Authorization", `Bearer ${token}`);
  }

  const raw = content instanceof ReadableStream || typeof content === "string" ? content : JSON.stringify(content);

  return new Request(BASE + path, { method, headers, body: method === "GET" || method === "HEAD" ? undefined : raw });
}

async function stored() {
  const { results } = await env.DB.prepare("SELECT project_id, release, asset, payload FROM source_maps ORDER BY project_id, release").all();

  return results;
}

async function hashes(): Promise<(string | null)[]> {
  const { results } = await env.DB.prepare("SELECT upload_token_hash FROM projects ORDER BY id").all<{ upload_token_hash: string | null }>();

  return results.map((row) => row.upload_token_hash);
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

describe("uploading maps with a token", () => {
  it("stores a map for the token's project only, whatever project the body names", async () => {
    const web = await createProject("web");
    const other = await createProject("other");
    const token = await newToken(web.id);

    const response = await call(put(token, { ...body, project_id: other.id, map: { ...map, sourcesContent: ["private"] } }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(await stored()).toEqual([{ project_id: web.id, release: "abc", asset: "/js/app.js", payload: JSON.stringify(map) }]);
    expect((await call(put(token, { ...body, release: "b", project_id: "junk" }))).status).toBe(200);
  });

  it("charges two rows, repeats for free and never replaces a map", async () => {
    const web = await createProject("web");
    const token = await newToken(web.id);
    const usage = () => env.DB.prepare("SELECT rows_written FROM usage_daily WHERE project_id = 0").first<number>("rows_written");
    const before = (await usage())!;
    const counted = countingEnv();

    expect((await call(put(token), counted)).status).toBe(200);
    expect(await usage()).toBe(before + 2);
    expect(counted.rowsWritten()).toBe(2);

    expect((await call(put(token))).status).toBe(200);
    expect((await call(put(token, { ...body, map: { ...map, mappings: "CAAA" } }))).status).toBe(409);
    expect(await usage()).toBe(before + 2);
    expect(await stored()).toMatchObject([{ payload: JSON.stringify(map) }]);
    expect((await call(put(token, { ...body, release: "b" }), { ...env, STORAGE_SOFT_BYTES: "1" })).status).toBe(429);
  });

  it("limits one release to 300 files and 6 MiB, so that it cannot take the store from other projects", async () => {
    const web = await createProject("web");
    const other = await createProject("other");
    const token = await newToken(web.id);
    const fill = (release: string, files: number, bytes: number) => env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?1)
       INSERT INTO source_maps (project_id, release, asset, created_at, bytes, payload) SELECT ?2, ?3, '/' || i, 0, ?4, '{}' FROM n`,
    ).bind(files, web.id, release, bytes).run();
    const size = JSON.stringify(map).length;
    await fill("files", 299, 100);
    await fill("bytes", 1, 6 * 1024 * 1024 - size);

    for (const release of ["files", "bytes"]) {
      const last = { ...body, release };
      const over = { ...last, asset: "/more/app.js" };
      const owner = call(adminRequest("PUT", "/api/admin/source-maps", { cookie, body: { ...over, project_id: web.id } }));

      expect((await owner).status).toBe(200);
      expect((await call(put(token, last))).status, release).toBe(429);
      expect((await call(adminRequest("PUT", "/api/admin/source-maps", { cookie, body: { ...last, project_id: web.id } }))).status).toBe(429);
      expect((await call(put(token, over))).status).toBe(200);
    }

    expect((await call(put(token, { ...body, release: "next" }))).status).toBe(200);
    expect((await call(put(await newToken(other.id), { ...body, release: "files" }))).status).toBe(200);
  });

  describe("when the store is full", () => {
    let web: { id: number; key: string };
    let token: string;

    // Old releases with `files` maps each, the first one the oldest.
    const fill = (releases: number, files: number, bytes: number) =>
      env.DB.prepare(
        `WITH RECURSIVE r(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM r WHERE i < ?2),
           f(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM f WHERE i < ?3)
         INSERT INTO source_maps (project_id, release, asset, created_at, bytes, payload)
         SELECT ?1, 'old' || r.i, '/' || f.i, r.i, ?4, '{}' FROM r, f`,
      ).bind(web.id, releases, files, bytes).run();

    async function refused(upload: object, base: Env = env): Promise<number> {
      const counted = countingEnv(base);

      expect((await call(put(token, upload), counted)).status).toBe(429);

      return counted.rowsWritten();
    }

    beforeEach(async () => {
      web = await createProject("web");
      token = await newToken(web.id);
    });

    it.each([
      ["32 MiB", 8, 1, 4 * 1024 * 1024],
      ["1,500 files", 6, 250, 100],
    ])("makes room in the next hour at %s", async (_name, releases, files, bytes) => {
      await fill(releases, files, bytes);

      // The flag and the record of its write, once.
      expect(await refused(body)).toBe(2);
      expect(await refused(body)).toBe(0);

      await runCleanup(env, Date.UTC(2026, 11, 20, 13));

      const left = new Set((await stored()).map(({ release }) => release));

      expect([...left]).toEqual([releases - 2, releases - 1, releases].map((n) => `old${n}`));
      expect((await call(put(token))).status).toBe(200);
    });

    it("writes nothing when the upload is also refused for another reason", async () => {
      await fill(8, 1, 4 * 1024 * 1024);
      await env.DB.prepare("UPDATE source_maps SET bytes = 6 * 1024 * 1024 WHERE release = 'old8'").run();

      expect(await refused({ ...body, release: "old8" })).toBe(0);
      expect(await refused(body, { ...env, DAILY_WRITE_BUDGET: "2" })).toBe(0);
      expect(await refused(body)).toBe(2);
    });
  });

  it("gives the same 401 to every bad token before it reads the body", async () => {
    const web = await createProject("web");
    const old = await newToken(web.id);
    const revoked = await newToken(web.id);
    await patch(web.id, { revoke_upload_token: true });
    const tokens = [null, "", web.key, "ooops_", UNKNOWN.toUpperCase(), UNKNOWN + "0", ` ${UNKNOWN}`, await sha256(revoked), UNKNOWN, old, revoked];
    const answers = new Set<string>();

    for (const token of tokens) {
      const request = put(token);
      const response = await call(request);

      expect(response.status, String(token)).toBe(401);
      expect(request.bodyUsed).toBe(false);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      answers.add(await response.text());
    }

    expect([...answers]).toEqual(['{"error":"unauthorized"}']);
    expect(await stored()).toEqual([]);
  });

  it("asks D1 nothing for a malformed token and only once for an unknown one", async () => {
    const counted = countingEnv();

    for (const header of ["", "Bearer", "Bearer x", `Basic ${UNKNOWN}`, UNKNOWN, `Bearer ${UNKNOWN} x`]) {
      const request = new Request(BASE + PATH, { method: "PUT", headers: { Authorization: header }, body: "{}" });
      expect((await call(request, counted)).status, header).toBe(401);
    }

    expect(counted.queries()).toBe(0);
    expect((await call(put(UNKNOWN), counted)).status).toBe(401);
    expect(counted.queries()).toBe(1);
  });

  it("stops accepting a token at once when another isolate changes it", async () => {
    const web = await createProject("web");
    const token = await newToken(web.id);
    expect((await ingest(web.key, [item()])).status).toBe(202);
    expect((await call(put(token))).status).toBe(200);

    // Direct, so this isolate's memory is not told about it.
    await env.DB.prepare("UPDATE projects SET upload_token_hash = 'other'").run();

    expect((await call(put(token, { ...body, release: "b" }))).status).toBe(401);
  });

  it("allows only PUT on the exact path, without CORS", async () => {
    const web = await createProject("web");
    const token = await newToken(web.id);
    await call(put(token));

    for (const method of ["GET", "HEAD", "POST", "OPTIONS", "PATCH", "DELETE"]) {
      const response = await call(put(token, body, method));

      expect(response.status, method).toBe(405);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect([...response.headers.keys()].filter((name) => name.startsWith("access-control"))).toEqual([]);
      expect(await response.text()).not.toContain("src/app.ts");
    }

    for (const path of [`${PATH}/`, `${PATH}/child`]) {
      expect((await call(put(token, body, "PUT", path))).status).toBe(404);
    }

    expect(await stored()).toHaveLength(1);
  });
});

describe("a token that changes during the upload", () => {
  const changes: Record<string, (id: number) => Promise<unknown>> = {
    rotated: (id) => patch(id, { rotate_upload_token: true }),
    revoked: (id) => patch(id, { revoke_upload_token: true }),
    "gone with its project": (id) => call(adminRequest("DELETE", `/api/admin/projects/${id}`, { cookie })),
  };
  const rows = () => env.DB.prepare("SELECT rows_written FROM usage_daily WHERE project_id = 0").first<number>("rows_written");

  for (const [name, change] of Object.entries(changes)) {
    it(`writes nothing when it is ${name} right before the insert`, async () => {
      const web = await createProject("web");
      const token = await newToken(web.id);
      let charged: number | null = null;
      const racing = {
        ...env,
        DB: {
          prepare: (sql: string) => env.DB.prepare(sql),
          batch: async (statements: D1PreparedStatement[]) => {
            await change(web.id);
            charged = await rows();

            return env.DB.batch(statements);
          },
        } as unknown as D1Database,
      };

      const response = await call(put(token), racing);

      expect(charged).not.toBeNull();
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "unauthorized" });
      expect(await stored()).toEqual([]);
      expect(await rows()).toBe(charged);
    });

    it(`gives 401 when it is ${name} while the body arrives, also for a stored map`, async () => {
      const web = await createProject("web");
      const token = await newToken(web.id);
      expect((await call(put(token))).status).toBe(200);
      const stream = new ReadableStream({
        async pull(controller) {
          await change(web.id);
          controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
          controller.close();
        },
      }, { highWaterMark: 0 });

      const response = await call(put(token, stream));

      expect(response.status).toBe(401);
      expect(await stored()).toHaveLength(1);
    });
  }
});

describe("what the token cannot do", () => {
  it("opens no admin, MCP or ingest route", async () => {
    const web = await createProject("web");
    const token = await newToken(web.id);
    await call(put(token));
    const admin = [
      ["GET", "/me"], ["GET", "/projects"], ["GET", "/usage"], ["POST", "/source-maps"], ["PUT", "/source-maps"],
      ["PATCH", `/projects/${web.id}`], ["DELETE", `/projects/${web.id}`], ["GET", "/issues?project_id=all"],
    ];

    for (const [method, path] of admin) {
      const request = put(token, { ...body, project_id: web.id, rotate_upload_token: true }, method, `/api/admin${path}`);
      request.headers.set("Origin", BASE);

      expect((await call(request)).status, `${method} ${path}`).toBe(401);
    }

    const access = { ...env, AUTH_MODE: "access", ACCESS_TEAM_DOMAIN: "test.cloudflareaccess.com", ACCESS_AUD: "admin", ACCESS_MCP_AUD: "mcp" } as Env;
    const mcp = new Request("https://errors.risanb.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect((await call(mcp, access)).status).toBe(401);

    for (const key of [token, token.slice(6), await sha256(token)]) {
      const request = ingestRequest(key, { items: [item()] });
      request.headers.set("Authorization", `Bearer ${token}`);
      expect((await call(request)).status).toBe(401);
    }

    expect(await stored()).toHaveLength(1);
    expect(await hashes()).toEqual([await sha256(token)]);
  });
});

describe("managing the token", () => {
  it("shows a new token once and stores only its SHA-256", async () => {
    const web = await createProject("web");
    const created = await patch(web.id, { rotate_upload_token: true });
    const token = created.data.upload_token as string;

    expect(token).toMatch(/^ooops_[0-9a-f]{64}$/);
    expect(created.data).toMatchObject({ id: web.id, public_key: web.key, has_upload_token: true });
    expect(created.response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await hashes()).toEqual([await sha256(token)]);

    const rotated = await newToken(web.id);
    expect(rotated).not.toBe(token);
    expect((await call(put(token))).status).toBe(401);
    expect((await call(put(rotated))).status).toBe(200);

    const revoked = await patch(web.id, { revoke_upload_token: true });
    expect(revoked.data.has_upload_token).toBe(false);
    expect(revoked.data).not.toHaveProperty("upload_token");
    expect(await hashes()).toEqual([null]);
    expect((await patch(999, { rotate_upload_token: true })).response.status).toBe(404);
  });

  it("creates only when there is no token, so a stale tab cannot replace a working one", async () => {
    const web = await createProject("web");
    const created = await patch(web.id, { create_upload_token: true });
    const token = created.data.upload_token as string;
    expect(created.response.status).toBe(200);
    expect(created.data.has_upload_token).toBe(true);

    const second = await patch(web.id, { create_upload_token: true, max_issues: 7 });
    expect(second.response.status).toBe(409);
    expect(second.data).toEqual({ error: expect.stringContaining("already has an upload token") });
    expect((await call(put(token))).status).toBe(200);
    expect(await env.DB.prepare("SELECT max_issues FROM projects").first("max_issues")).toBe(2000);
    expect((await patch(999, { create_upload_token: true })).response.status).toBe(404);

    const flags = ["create_upload_token", "rotate_upload_token", "revoke_upload_token"];

    for (const pair of [[0, 1], [0, 2], [1, 2], [0, 1, 2]]) {
      const change = Object.fromEntries(pair.map((index) => [flags[index], true]));
      expect((await patch(web.id, change)).response.status).toBe(400);
    }

    expect(await hashes()).toEqual([await sha256(token)]);
  });

  it("keeps the old token, key and limits when the accounting write fails", async () => {
    const web = await createProject("web");
    const token = await newToken(web.id);
    const row = () => env.DB.prepare("SELECT * FROM projects").first();
    const before = await row();
    await env.DB.prepare("CREATE TRIGGER broken BEFORE INSERT ON usage_daily BEGIN SELECT RAISE(ABORT, 'injected'); END").run();

    for (const change of [{ rotate_upload_token: true }, { revoke_upload_token: true }, { rotate_key: true }, { max_issues: 5 }]) {
      const { response, text } = await patch(web.id, change);
      expect(response.status).toBe(500);
      expect(text).toBe('{"error":"internal error"}');
    }

    await env.DB.prepare("DROP TRIGGER broken").run();
    expect(await row()).toEqual(before);
    expect((await call(put(token))).status).toBe(200);
  });

  it("keeps the hash and the token out of every other response and the logs", async () => {
    const logs = (["log", "error", "warn", "info", "debug"] as const).map((level) => vi.spyOn(console, level));
    const web = await createProject("web");
    await ingest(web.key, [item({ sample: { stack: "x" } })]);
    const created = await patch(web.id, { rotate_upload_token: true });
    const token = created.data.upload_token as string;
    const hash = (await hashes())[0]!;
    const read = (path: string) => call(adminRequest("GET", `/api/admin${path}`, { cookie })).then((response) => response.text());
    const list = await read("/projects");
    const texts = [
      list,
      (await patch(web.id, { max_issues: 10 })).text,
      (await patch(web.id, { rotate_key: true })).text,
      await read("/issues?project_id=all"),
      await read("/issues/1"),
      await read("/usage"),
      await read("/analytics"),
      await (await call(put(token))).text(),
      await (await call(adminRequest("POST", "/api/admin/projects", { cookie, body: { name: "new" } }))).text(),
    ];
    const failing = { ...env, DB: { prepare: () => { throw new Error("D1 failed"); } } as unknown as D1Database };
    const failure = await call(put(token), failing);
    expect(failure.status).toBe(500);
    expect(failure.headers.get("Cache-Control")).toBe("private, no-store");

    expect(JSON.parse(list).projects).toMatchObject([{ id: web.id, has_upload_token: true }]);
    expect(JSON.parse(texts.at(-1)!).has_upload_token).toBe(false);
    expect(created.text).not.toContain(hash);

    for (const text of [...texts, JSON.stringify(logs.flatMap((log) => log.mock.calls.map(String)))]) {
      expect(text).not.toContain(hash);
      expect(text).not.toContain(token);
      expect(text).not.toContain("upload_token_hash");
    }
  });

  it("accounts for every row of a change and costs nothing extra when the project is deleted", async () => {
    const web = await createProject("web");
    const usage = async () => (await env.DB.prepare("SELECT rows_written FROM usage_daily WHERE project_id = 0").first<number>("rows_written")) ?? 0;

    for (const body of [{ create_upload_token: true }, { max_issues: 9 }, { rotate_key: true, rotate_upload_token: true }, { revoke_upload_token: true }, { name: "shop" }, { address: "shop.example.com" }, { name: "store", rotate_key: true }]) {
      const change = countingEnv();
      const before = await usage();
      await call(adminRequest("PATCH", `/api/admin/projects/${web.id}`, { cookie, body }), change);
      expect(change.rowsWritten()).toBeGreaterThan(0);
      expect((await usage()) - before).toBe(change.rowsWritten());
    }

    const removal = countingEnv();
    await call(adminRequest("DELETE", `/api/admin/projects/${web.id}`, { cookie }), removal);
    // PROJECT_ROW_ROWS in admin.ts.
    expect(removal.runs[0]!.meta.rows_written).toBeLessThanOrEqual(3);
  });
});
