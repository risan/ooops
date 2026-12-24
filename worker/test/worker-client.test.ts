import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { waitUntil } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type WorkerOptions, workerClient } from "../../client/src/worker";

const OPTIONS: WorkerOptions = { endpoint: "https://errors.example.test/api/ingest", key: "k", release: "abc1234", environment: "production" };

type Item = { type: string; message: string; sample: { tags?: Record<string, string>; stack?: string } };

let bodies: { release: string; environment: string; items: Item[] }[];
let respond: () => Promise<Response>;

// Nothing here may reach a real address.
beforeEach(() => {
  bodies = [];
  respond = async () => new Response("{}", { status: 202 });
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));

    return respond();
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function thrownBy(run: () => unknown): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }

  return undefined;
}

describe("watch", () => {
  const error = new RangeError("out of range");
  const failing = {
    name: "app",
    async fetch(_request: Request, _env: unknown, _context: ExecutionContext): Promise<Response> {
      throw error;
    },
    scheduled(_event: unknown, _env: unknown, _context: ExecutionContext): Promise<void> {
      throw error;
    },
    async queue(_batch: unknown, _env: unknown, _context: ExecutionContext): Promise<void> {
      throw error;
    },
    async email(_message: unknown, _env: unknown, _context: ExecutionContext): Promise<void> {
      throw error;
    },
  };

  it.each(["fetch", "scheduled", "queue", "email"] as const)("reports what %s throws once, and throws the same error", async (name) => {
    const context = createExecutionContext();
    const event = new Request("https://app.test/orders/123?token=secret", { method: "POST" });

    expect(await thrownBy(() => workerClient(OPTIONS).watch(failing)[name](event, {}, context))).toBe(error);
    await waitOnExecutionContext(context);

    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ release: "abc1234", environment: "production" });
    expect(bodies[0]!.items).toMatchObject([{ type: "RangeError", message: "out of range" }]);
    expect(bodies[0]!.items[0]!.sample.tags).toEqual({ handler: name, ...(name === "fetch" && { request: "POST /orders/123" }) });
  });

  it("removes private parts of the path with redact", async () => {
    const context = createExecutionContext();
    await thrownBy(() => workerClient({ ...OPTIONS, redact: true }).watch(failing).fetch(new Request("https://app.test/orders/123"), {}, context));
    await waitOnExecutionContext(context);

    expect(bodies[0]!.items[0]!.sample.tags!.request).toBe("GET /orders/<n>");
  });

  it("changes nothing for a handler that works", async () => {
    const context = createExecutionContext();
    const answer = new Response("ok");
    const handler = {
      answer,
      fetch(_request: Request, env: { from: string }, _context: ExecutionContext) {
        expect(env).toEqual({ from: "test" });

        return this.answer;
      },
    };
    const watched = workerClient(OPTIONS).watch(handler);

    // Without await: a handler may answer at once.
    expect(watched.fetch(new Request("https://app.test/"), { from: "test" }, context)).toBe(answer);
    expect(Object.keys(watched)).toEqual(["answer", "fetch"]);
    await waitOnExecutionContext(context);
    expect(bodies).toEqual([]);
  });
});

describe("watch keeps the handler as it is", () => {
  const run = (handler: { scheduled(...args: unknown[]): unknown }) => thrownBy(() => handler.scheduled({}, {}, createExecutionContext()));

  it("throws at once when the handler does", () => {
    expect(() => workerClient(OPTIONS).watch({ scheduled(..._args: unknown[]) { throw new Error("now"); } }).scheduled({}, {}, createExecutionContext())).toThrow("now");
  });

  it("finds inherited handlers, and runs no other getter", async () => {
    class Base {
      scheduled(..._args: unknown[]): unknown {
        throw new Error("inherited");
      }
    }

    class App extends Base {
      get other(): never {
        throw new Error("read");
      }
    }

    const watched = workerClient(OPTIONS).watch(Object.freeze(new App()));
    expect(watched).toBeInstanceOf(App);
    expect(await run(watched)).toMatchObject({ message: "inherited" });
    expect(bodies).toHaveLength(1);
  });

  it.each([undefined, null, { ...OPTIONS, skipEnvironments: 7 }, { ...OPTIONS, environment: "test" }])("with the options %j", async (options) => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const handler = { scheduled(..._args: unknown[]) { throw new Error("own"); } };
    const watched = workerClient(options as unknown as WorkerOptions).watch(handler);
    expect(await run(watched)).toMatchObject({ message: "own" });
    expect(bodies).toEqual([]);
  });

  it("does not follow later changes of the options", async () => {
    const options = { ...OPTIONS };
    const watched = workerClient(options).watch({ scheduled(..._args: unknown[]) { throw new Error("x"); } });
    options.environment = "development";
    await run(watched);
    expect(bodies[0]!.environment).toBe("production");
  });
});

it("reports a job that ended well", async () => {
  const context = createExecutionContext();
  workerClient(OPTIONS).checkIn("digest", 1440, context);
  await waitOnExecutionContext(context);
  expect(bodies).toMatchObject([{ environment: "production", job: { name: "digest", every: 1440 } }]);
});

it("keeps the Worker running until a job is reported, also on the second try", async () => {
  const first = Promise.withResolvers<Response>();
  respond = () => (bodies.length === 1 ? first.promise : new Response("{}", { status: 202 }));
  const pending: Promise<unknown>[] = [];
  workerClient(OPTIONS).checkIn("digest", 1440, { waitUntil: (promise) => void pending.push(promise) });
  let done = false;
  const finished = pending[0]!.then(() => { done = true; });
  await scheduler.wait(20);
  expect([pending.length, done, bodies.length]).toEqual([1, false, 1]);
  first.resolve(new Response(null, { status: 503 }));
  await scheduler.wait(20);
  expect(done).toBe(false);
  await finished;
  expect(bodies).toHaveLength(2);
});

describe("handled errors", () => {
  it("keeps the Worker running until the error is sent", async () => {
    const answer = Promise.withResolvers<Response>();
    respond = () => answer.promise;
    const pending: Promise<unknown>[] = [];
    workerClient(OPTIONS).captureException(new Error("x"), { waitUntil: (promise) => void pending.push(promise) });
    expect(pending).toHaveLength(1);

    let done = false;
    const finished = pending[0]!.then(() => { done = true; });
    await scheduler.wait(20);
    expect(done).toBe(false);
    answer.resolve(new Response("{}", { status: 202 }));
    await finished;
  });

  it("sends an error and a message with the global waitUntil", async () => {
    const pending: Promise<unknown>[] = [];
    const client = workerClient(OPTIONS);
    const context = { waitUntil: (promise: Promise<unknown>) => { pending.push(promise); waitUntil(promise); } };
    client.captureException(new Error("mail refused"), context, { tags: { part: "digest" } });
    client.captureMessage("slow", context, "warning");
    await Promise.all(pending);

    expect(bodies.flatMap(({ items }) => items)).toMatchObject([
      { message: "mail refused", sample: { tags: { part: "digest" } } },
      { message: "slow", level: "warning" },
    ]);
  });

  it("does not break the Worker when the tracker or the context fails", async () => {
    respond = async () => {
      throw new Error("no network");
    };
    const context = createExecutionContext();
    workerClient(OPTIONS).captureException(new Error("x"), context);
    await waitOnExecutionContext(context);

    expect(() => workerClient(OPTIONS).captureException(new Error("x"), undefined as never)).not.toThrow();
  });

  it.each([{ environment: "development" }, { key: "" }, { endpoint: "" }, { skipEnvironments: ["production"] }])("sends nothing with %j", async (change) => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    const context = createExecutionContext();
    workerClient({ ...OPTIONS, ...change }).captureException(new Error("x"), context);
    await waitOnExecutionContext(context);

    expect(bodies).toEqual([]);
  });
});
