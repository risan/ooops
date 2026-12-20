import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  BASE,
  DAY_MS,
  NOON,
  call,
  createProject,
  ingest,
  ingestRequest,
  issueRow,
  item,
  resetAll,
  setNow,
  tableCounts,
} from "./helpers";

const HOUR_MS = 3_600_000;

beforeEach(async () => {
  await resetAll();
});

async function samplesOf(issueId: number) {
  const { results } = await env.DB.prepare("SELECT slot, ts, release, environment, data FROM samples WHERE issue_id = ? ORDER BY slot")
    .bind(issueId)
    .all<{ slot: number; ts: number; release: string; environment: string; data: string }>();

  return results;
}

describe("ingest request handling", () => {
  it("accepts a text/plain batch with CORS headers", async () => {
    const project = await createProject("web");

    const response = await ingest(project.key, [item()]);

    expect(response.status).toBe(202);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After");
    expect(await response.json()).toEqual({ accepted: 1 });
  });

  it("answers a preflight with CORS headers and no D1 work", async () => {
    const response = await call(new Request(`${BASE}/api/ingest?key=x`, { method: "OPTIONS" }));

    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("rejects an unknown key", async () => {
    const response = await ingest("f".repeat(32), [item()]);

    expect(response.status).toBe(401);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("rejects a malformed key", async () => {
    for (const key of ["", "abc", "A".repeat(32), "g".repeat(32), "a".repeat(33)]) {
      const response = await ingest(key, [item()]);
      expect(response.status).toBe(401);
    }
  });

  it("rejects a body over 64 KB by Content-Length", async () => {
    const project = await createProject("web");
    const body = JSON.stringify({ items: [item({ message: "x".repeat(70_000) })] });

    const response = await call(ingestRequest(project.key, body));

    expect(response.status).toBe(413);
  });

  it("rejects a streamed body over 64 KB with no Content-Length", async () => {
    const project = await createProject("web");
    const chunk = new TextEncoder().encode("x".repeat(16_384));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 5) {
          controller.close();

          return;
        }

        sent += 1;
        controller.enqueue(chunk);
      },
    });

    const request = new Request(`${BASE}/api/ingest?key=${project.key}`, { method: "POST", body: stream });
    expect(request.headers.get("Content-Length")).toBeNull();

    const response = await call(request);

    expect(response.status).toBe(413);
  });

  it("answers a failed body read with 400 and CORS headers", async () => {
    const project = await createProject("web");
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("client went away"));
      },
    });

    const response = await call(new Request(`${BASE}/api/ingest?key=${project.key}`, { method: "POST", body: stream }));

    expect(response.status).toBe(400);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it("rejects bad JSON and bad shapes with 400", async () => {
    const project = await createProject("web");
    const tooMany = Array.from({ length: 51 }, (_, index) => item({ fp: index.toString(16).padStart(16, "0") }));
    const bodies: unknown[] = [
      "{not json",
      "[]",
      { items: "nope" },
      { items: [] },
      { items: tooMany },
      { items: [item({ fp: "XYZ" })] },
      { items: [item({ fp: "abc" })] },
      { items: [item({ fp: "a".repeat(65) })] },
      { items: [item({ level: "fatal" })] },
      { items: [item({ count: 0 })] },
      { items: [item({ count: 1.5 })] },
      { items: [item({ count: 1_000_001 })] },
      { items: [item({ count: "3" })] },
      { items: [item({ message: 42 })] },
      { items: [null] },
    ];

    for (const body of bodies) {
      const response = await call(ingestRequest(project.key, body));
      expect(response.status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }

    expect((await tableCounts()).issues).toBe(0);
  });

  it("accepts the edge values", async () => {
    const project = await createProject("web");

    const response = await ingest(project.key, [
      item({ fp: "abcdef01", count: 1_000_000, level: "info" }),
      item({ fp: "f".repeat(64), level: "warning" }),
    ]);

    expect(response.status).toBe(202);
  });

  it("cuts message and type", async () => {
    const project = await createProject("web");

    await ingest(project.key, [item({ message: "m".repeat(1500), type: "T".repeat(300) })]);

    const issue = await issueRow(project.id, "0123456789abcdef");
    expect((issue!.message as string).length).toBe(1000);
    expect((issue!.type as string).length).toBe(200);
  });

  it("drops a sample over 8 KB but still counts the item", async () => {
    const project = await createProject("web");

    const response = await ingest(project.key, [item({ count: 4, sample: { stack: "s".repeat(9000) } })]);

    expect(response.status).toBe(202);
    const issue = await issueRow(project.id, "0123456789abcdef");
    expect(issue!.count).toBe(4);
    expect(issue!.sample_seq).toBe(0);
    expect(await samplesOf(issue!.id)).toEqual([]);
  });
});

describe("issue grouping", () => {
  it("adds repeats to one issue and moves last_seen", async () => {
    const project = await createProject("web");

    await ingest(project.key, [item({ count: 3 })]);
    setNow(NOON + 60_000);
    await ingest(project.key, [item({ count: 2 })], env, { release: "1.0.1" });

    const issue = await issueRow(project.id, "0123456789abcdef");
    expect(issue!.count).toBe(5);
    expect(issue!.first_seen).toBe(NOON);
    expect(issue!.last_seen).toBe(NOON + 60_000);
    expect(issue!.last_release).toBe("1.0.1");
    expect((await tableCounts()).issues).toBe(1);
  });

  it("merges a fingerprint repeated in one batch", async () => {
    const project = await createProject("web");

    const response = await ingest(project.key, [
      item({ count: 2, first_ts: NOON - 1000, last_ts: NOON - 500, sample: { stack: "first" } }),
      item({ count: 3, first_ts: NOON - 2000, last_ts: NOON, sample: { stack: "second" } }),
    ]);

    expect(await response.json()).toEqual({ accepted: 1 });
    const issue = await issueRow(project.id, "0123456789abcdef");
    expect(issue!.count).toBe(5);
    expect(issue!.first_seen).toBe(NOON - 2000);
    expect(issue!.last_seen).toBe(NOON);
    const samples = await samplesOf(issue!.id);
    expect(samples).toHaveLength(1);
    expect(JSON.parse(samples[0]!.data)).toEqual({ stack: "first" });
  });

  it("keeps the same fingerprint in two projects apart", async () => {
    const web = await createProject("web");
    const api = await createProject("api");

    await ingest(web.key, [item({ count: 1 })]);
    await ingest(api.key, [item({ count: 7 })]);

    expect((await issueRow(web.id, "0123456789abcdef"))!.count).toBe(1);
    expect((await issueRow(api.id, "0123456789abcdef"))!.count).toBe(7);
  });

  it("clamps timestamps to the last 24 hours", async () => {
    const project = await createProject("web");

    await ingest(project.key, [item({ first_ts: NOON - 10 * DAY_MS, last_ts: NOON + 10 * DAY_MS })]);

    const issue = await issueRow(project.id, "0123456789abcdef");
    expect(issue!.first_seen).toBe(NOON - DAY_MS);
    expect(issue!.last_seen).toBe(NOON);
  });
});

describe("samples", () => {
  it("stores a sample for a new issue in slot 0", async () => {
    const project = await createProject("web");

    await ingest(project.key, [item({ sample: { stack: "at a (app.js)" } })]);

    const issue = await issueRow(project.id, "0123456789abcdef");
    const samples = await samplesOf(issue!.id);
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ slot: 0, ts: NOON, release: "1.0.0", environment: "test" });
    expect(JSON.parse(samples[0]!.data)).toEqual({ stack: "at a (app.js)" });
    expect(issue!.sample_seq).toBe(1);
    expect(issue!.last_sample_at).toBe(NOON);
  });

  it("skips samples within an hour and takes one after", async () => {
    const project = await createProject("web");

    await ingest(project.key, [item({ sample: { n: 1 } })]);
    setNow(NOON + HOUR_MS - 1);
    await ingest(project.key, [item({ sample: { n: 2 } })]);

    let issue = await issueRow(project.id, "0123456789abcdef");
    expect(await samplesOf(issue!.id)).toHaveLength(1);
    expect(issue!.sample_seq).toBe(1);

    setNow(NOON + HOUR_MS);
    await ingest(project.key, [item({ sample: { n: 3 } })]);

    issue = await issueRow(project.id, "0123456789abcdef");
    const samples = await samplesOf(issue!.id);
    expect(samples.map((sample) => [sample.slot, JSON.parse(sample.data).n])).toEqual([
      [0, 1],
      [1, 3],
    ]);
    expect(issue!.sample_seq).toBe(2);
  });

  it("reuses three slots in a circle", async () => {
    const project = await createProject("web");

    for (let n = 0; n < 5; n += 1) {
      setNow(NOON + n * HOUR_MS);
      await ingest(project.key, [item({ sample: { n } })]);
    }

    const issue = await issueRow(project.id, "0123456789abcdef");
    const samples = await samplesOf(issue!.id);
    expect(samples.map((sample) => [sample.slot, JSON.parse(sample.data).n])).toEqual([
      [0, 3],
      [1, 4],
      [2, 2],
    ]);
    expect(issue!.sample_seq).toBe(5);
  });

  it("reopens a resolved issue and samples it within the hour", async () => {
    const project = await createProject("web");
    await ingest(project.key, [item({ sample: { n: 1 } })]);
    await env.DB.prepare("UPDATE issues SET status = 'resolved'").run();

    setNow(NOON + 60_000);
    await ingest(project.key, [item({ sample: { n: 2 } })]);

    const issue = await issueRow(project.id, "0123456789abcdef");
    expect(issue!.status).toBe("open");
    expect(issue!.count).toBe(2);
    expect(await samplesOf(issue!.id)).toHaveLength(2);
  });

  it("keeps an ignored issue ignored, counting, without samples", async () => {
    const project = await createProject("web");
    await ingest(project.key, [item()]);
    await env.DB.prepare("UPDATE issues SET status = 'ignored'").run();

    setNow(NOON + 2 * HOUR_MS);
    await ingest(project.key, [item({ count: 4, sample: { n: 2 } })]);

    const issue = await issueRow(project.id, "0123456789abcdef");
    expect(issue!.status).toBe("ignored");
    expect(issue!.count).toBe(5);
    expect(issue!.sample_seq).toBe(0);
    expect(await samplesOf(issue!.id)).toEqual([]);
  });
});

describe("daily counts", () => {
  it("keeps one row per issue per UTC day", async () => {
    const project = await createProject("web");

    await ingest(project.key, [item({ count: 2 })]);
    await ingest(project.key, [item({ count: 3 })]);
    setNow(NOON + DAY_MS);
    await ingest(project.key, [item({ count: 5 })]);

    const issue = await issueRow(project.id, "0123456789abcdef");
    const { results } = await env.DB.prepare("SELECT day, count FROM issue_daily WHERE issue_id = ? ORDER BY day")
      .bind(issue!.id)
      .all();
    const today = Math.floor(NOON / DAY_MS);
    expect(results).toEqual([
      { day: today, count: 5 },
      { day: today + 1, count: 5 },
    ]);
  });

  it("records accepted items and estimated writes for the project", async () => {
    const project = await createProject("web");

    await ingest(project.key, [item(), item({ fp: "1111111111111111" })]);

    const usage = await env.DB.prepare("SELECT * FROM usage_daily WHERE project_id = ?").bind(project.id).first();
    expect(usage).toMatchObject({ day: Math.floor(NOON / DAY_MS), items: 2, dropped: 0 });
    expect(usage!.rows_written as number).toBeGreaterThan(0);
  });
});
