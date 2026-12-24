import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { version } from "../package.json";
import { Client, SDK_NAME, captureException, checkIn, flush, init } from "../src/index";
import { type NodeProcess, installBrowserHooks, installConsoleCapture, installNodeHooks } from "../src/platform";

const NOON = Date.UTC(2026, 11, 20, 12, 0, 0);
const ENDPOINT = "https://snag.test/api/ingest";
const KEY = "0123456789abcdef0123456789abcdef";

type Sent = { url: string; init: RequestInit; body: { age: number; release?: string; environment?: string; sdk: string; items: SentItem[] }; bytes: number };
type SentItem = { fp: string; level: string; type: string; message: string; count: number; visits?: number; first_ts: number; last_ts: number; sample?: Record<string, unknown> };

let sent: Sent[];
let respond: (call: number) => Response | Promise<Response>;
let clients: Client[];

function fetchStub() {
  return vi.fn(async (url: string, requestInit: RequestInit) => {
    const text = String(requestInit.body);
    sent.push({ url, init: requestInit, body: JSON.parse(text), bytes: new TextEncoder().encode(text).byteLength });

    return respond(sent.length);
  });
}

function client(options: Partial<ConstructorParameters<typeof Client>[0]> = {}): Client {
  const created = new Client({ endpoint: ENDPOINT, key: KEY, release: "1.2.3", environment: "test", captureUnhandled: false, ...options });
  clients.push(created);

  return created;
}

function errorAt(name: string, message = "boom", type = "Error"): Error {
  const error = new Error(message);
  error.name = type;
  error.stack = `${type}: ${message}\n    at ${name} (https://app.test/assets/app.3f2a91c.js:10:5)\n    at main (https://app.test/assets/main.js:1:1)`;

  return error;
}

function items(): SentItem[] {
  return sent.flatMap((request) => request.body.items);
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOON });
  sent = [];
  clients = [];
  respond = () => new Response(JSON.stringify({ accepted: 1 }), { status: 202 });
  vi.stubGlobal("fetch", fetchStub());
});

afterEach(() => {
  for (const created of clients) {
    created.close();
  }

  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("batching", () => {
  it("sends repeats of one fingerprint once with a count", async () => {
    const c = client();
    const error = errorAt("render");

    c.captureException(error);
    vi.setSystemTime(NOON + 1000);
    c.captureException(error);
    c.captureException(errorAt("render", "other message"));
    c.captureException(errorAt("paint"));
    await c.flush();

    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.items).toHaveLength(2);
    expect(sent[0]!.body.items[0]).toMatchObject({ level: "error", type: "Error", message: "boom", count: 3, first_ts: NOON, last_ts: NOON + 1000 });
    expect(sent[0]!.body.items[1]).toMatchObject({ count: 1 });
  });

  it("posts text/plain to the endpoint with the key, release and environment", async () => {
    const c = client();

    c.captureMessage("hello", "warning");
    await c.flush();

    expect(sent[0]!.url).toBe(`${ENDPOINT}?key=${KEY}`);
    expect(sent[0]!.init.method).toBe("POST");
    expect(new Headers(sent[0]!.init.headers).get("Content-Type")).toBe("text/plain");
    expect(sent[0]!.init.keepalive).toBeUndefined();
    expect(sent[0]!.body).toMatchObject({ release: "1.2.3", environment: "test", sdk: expect.stringMatching(/^ooops-js\//) });
    expect(sent[0]!.body.items[0]).toMatchObject({ level: "warning", message: "hello", count: 1 });
  });

  it("sends the client's age, measured again for a retry", async () => {
    vi.stubGlobal("performance", undefined);
    const c = client();
    vi.setSystemTime(NOON + 1000);
    c.captureMessage("hello");
    respond = () => new Response(null, { status: 503 });
    await c.flush();
    respond = () => new Response("{}", { status: 202 });
    vi.setSystemTime(NOON + 61_000);
    await c.flush();

    expect(sent.map(({ body }) => body.age)).toEqual([1000, 61_000]);
  });

  it("counts the age from the page load, whenever the client starts and whatever the clock does", async () => {
    let running = 900_000.4;
    vi.stubGlobal("performance", { timeOrigin: NOON - 900_000, now: () => running });
    const c = client();
    c.captureMessage("started late");
    await c.flush();
    vi.setSystemTime(NOON - 3_600_000);
    running += 1000;
    c.captureMessage("clock set back");
    await c.flush();
    // The device slept for an hour, and performance.now() stopped.
    vi.setSystemTime(NOON + 3_600_000);
    c.captureMessage("after sleep");
    await c.flush();

    expect(sent.map(({ body }) => body.age)).toEqual([900_000, 901_000, 4_500_000]);
  });

  it("measures its own lifetime where performance has no start time", async () => {
    vi.stubGlobal("performance", { timeOrigin: 0, now: () => Date.now() });
    const c = client();
    vi.setSystemTime(NOON + 1000);
    c.captureMessage("in a Worker");
    await c.flush();

    expect(sent[0]!.body.age).toBe(1000);
  });

  it("keeps the sample of the first occurrence", async () => {
    const c = client();

    c.captureException(errorAt("render"), { extra: { n: 1 } });
    c.captureException(errorAt("render"), { extra: { n: 2 } });
    await c.flush();

    expect(items()[0]!.sample).toMatchObject({ extra: { n: 1 } });
    expect(String(items()[0]!.sample!.stack)).toContain("at render");
  });

  it("splits bodies under 60 KB and 50 items", async () => {
    const c = client();

    for (let n = 0; n < 30; n += 1) {
      const error = errorAt(`fn${n}`);
      error.stack = `${error.stack}\n${"x".repeat(9000)}`;
      c.captureException(error);
    }

    await c.flush();

    expect(sent.length).toBeGreaterThan(1);
    expect(items()).toHaveLength(30);

    for (const request of sent) {
      expect(request.bytes).toBeLessThan(60_000);
      expect(new TextEncoder().encode(JSON.stringify(request.body.items[0]!.sample)).byteLength).toBeLessThanOrEqual(8192);
    }

    sent = [];

    for (let n = 0; n < 80; n += 1) {
      c.captureMessage(`message ${"xy".repeat(n + 1)}`);
    }

    await c.flush();

    expect(sent.map((request) => request.body.items.length)).toEqual([50, 30]);
  });

  it("flushes every 30 seconds by default", async () => {
    const c = client();
    c.captureException(errorAt("render"));

    await vi.advanceTimersByTimeAsync(29_999);
    expect(sent).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toHaveLength(1);
  });

  it("honours a custom flush interval", async () => {
    const c = client({ flushInterval: 5000 });
    c.captureException(errorAt("render"));

    await vi.advanceTimersByTimeAsync(5000);

    expect(sent).toHaveLength(1);
  });

  it("sends nothing when the buffer is empty", async () => {
    const c = client();

    await c.flush();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(sent).toHaveLength(0);
  });
});

describe("retry policy", () => {
  it("waits for Retry-After on 429 and keeps counting", async () => {
    const c = client();
    respond = (call) =>
      call === 1 ? new Response(JSON.stringify({ retry_after: 999 }), { status: 429, headers: { "Retry-After": "120" } }) : new Response("{}", { status: 202 });

    c.captureException(errorAt("render"));
    await c.flush();
    c.captureException(errorAt("render"));
    c.captureException(errorAt("render"));

    await vi.advanceTimersByTimeAsync(119_000);
    await c.flush();
    expect(sent).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1000);
    await c.flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]!.body.items[0]!.count).toBe(3);
  });

  it("falls back to the body's retry_after, then 60 seconds", async () => {
    const c = client({ flushInterval: 1e9 });
    respond = (call) => {
      if (call === 1) {
        return new Response(JSON.stringify({ retry_after: 10 }), { status: 429 });
      }

      if (call === 2) {
        return new Response("not json", { status: 429 });
      }

      return new Response("{}", { status: 202 });
    };

    c.captureException(errorAt("render"));
    await c.flush();
    await vi.advanceTimersByTimeAsync(9_999);
    await c.flush();
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await c.flush();
    expect(sent).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(59_999);
    await c.flush();
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await c.flush();
    expect(sent).toHaveLength(3);
  });

  it("backs off exponentially on 5xx and network errors, up to 5 minutes", async () => {
    const c = client({ flushInterval: 1e9 });
    let failures = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, requestInit: RequestInit) => {
        sent.push({ url, init: requestInit, body: JSON.parse(String(requestInit.body)), bytes: 0 });
        failures += 1;

        if (failures % 2 === 0) {
          throw new TypeError("network down");
        }

        return new Response("oops", { status: 503 });
      }),
    );

    c.captureException(errorAt("render"));
    const waits = [5, 10, 20, 40, 80, 160, 300, 300];

    for (const wait of waits) {
      const before = sent.length;
      await c.flush();
      expect(sent.length).toBe(before + 1);

      await vi.advanceTimersByTimeAsync(wait * 1000 - 1);
      await c.flush();
      expect(sent.length, `wait ${wait}`).toBe(before + 1);
      await vi.advanceTimersByTimeAsync(1);
    }

    c.captureException(errorAt("render"));
    vi.stubGlobal("fetch", fetchStub());
    await c.flush();
    expect(sent.at(-1)!.body.items[0]!.count).toBe(2);
  });

  it("drops a batch on 400, 401 and 413", async () => {
    for (const status of [400, 401, 413]) {
      sent = [];
      respond = (call) => (call === 1 ? new Response("{}", { status }) : new Response("{}", { status: 202 }));
      const c = client({ flushInterval: 1e9 });

      c.captureException(errorAt("render"));
      await c.flush();
      await c.flush();

      expect(sent, String(status)).toHaveLength(1);
    }
  });

  it("keeps later chunks after a 429 on the first", async () => {
    const c = client({ flushInterval: 1e9 });
    respond = (call) => (call === 1 ? new Response("{}", { status: 429, headers: { "Retry-After": "5" } }) : new Response("{}", { status: 202 }));

    for (let n = 0; n < 60; n += 1) {
      c.captureMessage(`message ${"xy".repeat(n + 1)}`);
    }

    await c.flush();
    expect(sent).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5000);
    await c.flush();
    expect(sent.slice(1).flatMap((request) => request.body.items)).toHaveLength(60);
  });
});

describe("in-flight sends", () => {
  function deferredFetch() {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, requestInit: RequestInit) => {
        sent.push({ url, init: requestInit, body: JSON.parse(String(requestInit.body)), bytes: 0 });
        calls += 1;

        if (calls === 1) {
          await gate;
        }

        return new Response("{}", { status: 202 });
      }),
    );

    return () => release();
  }

  it("flush waits for the send in flight, then sends what came in meanwhile", async () => {
    const c = client({ flushInterval: 1e9 });
    const release = deferredFetch();

    c.captureException(errorAt("first"));
    const first = c.flush();
    c.captureException(errorAt("second", "later"));
    const second = c.flush();
    release();
    await first;
    await second;

    expect(sent.map((request) => request.body.items.map((sentItem) => sentItem.message))).toEqual([["boom"], ["later"]]);
  });

  it("sends a Node crash event even when a periodic send was in flight", async () => {
    const c = client();
    const proc = new EventEmitter() as EventEmitter & { exit: ReturnType<typeof vi.fn>; stderr: { write: ReturnType<typeof vi.fn> } };
    proc.exit = vi.fn();
    proc.stderr = { write: vi.fn() };
    installNodeHooks(c, proc as unknown as NodeProcess);
    const release = deferredFetch();

    c.captureException(errorAt("periodic"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent).toHaveLength(1);

    proc.emit("uncaughtException", errorAt("crash", "fatal"));
    release();
    await vi.advanceTimersByTimeAsync(0);

    expect(sent).toHaveLength(2);
    expect(sent[1]!.body.items[0]!.message).toBe("fatal");
    expect(proc.exit).toHaveBeenCalledWith(1);
  });
});

describe("timeouts", () => {
  it("aborts a send after 10 seconds and treats it as a network error", async () => {
    const c = client({ flushInterval: 1e9 });
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (url: string, requestInit: RequestInit) =>
          new Promise<Response>((_, reject) => {
            sent.push({ url, init: requestInit, body: JSON.parse(String(requestInit.body)), bytes: 0 });
            requestInit.signal!.addEventListener("abort", () => reject(new DOMException("timed out", "TimeoutError")));
          }),
      ),
    );

    c.captureException(errorAt("render"));
    const pending = c.flush();
    controller.abort();
    await pending;

    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(sent[0]!.init.signal).toBe(controller.signal);

    c.captureException(errorAt("render"));
    vi.stubGlobal("fetch", fetchStub());
    await c.flush();
    expect(sent).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5000);
    await c.flush();
    expect(sent.at(-1)!.body.items[0]!.count).toBe(2);
    timeout.mockRestore();
  });

  it("sends without a signal where AbortSignal.timeout is missing", async () => {
    const original = AbortSignal.timeout;
    Object.defineProperty(AbortSignal, "timeout", { value: undefined, configurable: true, writable: true });

    try {
      const c = client();
      c.captureException(errorAt("render"));
      await c.flush();

      expect(sent).toHaveLength(1);
      expect(sent[0]!.init.signal).toBeUndefined();
    } finally {
      Object.defineProperty(AbortSignal, "timeout", { value: original, configurable: true, writable: true });
    }
  });
});

describe("limits", () => {
  it("holds at most 100 distinct issues in the buffer", async () => {
    const c = client();

    for (let n = 0; n < 150; n += 1) {
      c.captureMessage(`message ${"xy".repeat(n + 1)}`);
    }

    c.captureMessage(`message ${"xy".repeat(1)}`);
    await c.flush();

    expect(items()).toHaveLength(100);
    expect(items()[0]!.count).toBe(2);
  });

  it("sends at most 200 distinct issues per session", async () => {
    const c = client();

    for (let round = 0; round < 3; round += 1) {
      for (let n = 0; n < 100; n += 1) {
        c.captureMessage(`message ${"xy".repeat(round * 100 + n + 1)}`);
      }

      await c.flush();
    }

    expect(items()).toHaveLength(200);

    sent = [];
    c.captureMessage(`message ${"xy".repeat(1)}`);
    c.captureMessage(`message ${"xy".repeat(250)}`);
    await c.flush();
    expect(items()).toHaveLength(1);
  });
});

describe("samples", () => {
  it("cuts the stack, strips the URL and drops large tags or extra", async () => {
    vi.stubGlobal("location", { href: "https://app.test/checkout?token=secret#step2" });
    vi.stubGlobal("navigator", { userAgent: "TestAgent/1.0" });
    const c = client();
    const error = errorAt("render");
    error.stack = `${error.stack}\n${"y".repeat(20_000)}`;

    c.captureException(error, { tags: { page: "checkout" }, extra: { big: "z".repeat(5000) } });
    c.captureMessage("m".repeat(2000), "info", { tags: { t: "z".repeat(5000) }, extra: { ok: true } });
    await c.flush();

    const [first, second] = items();
    // The whole sample must fit the server's 8 KB sample limit.
    expect(new TextEncoder().encode(JSON.stringify(first!.sample)).byteLength).toBeLessThanOrEqual(8192);
    expect(String(first!.sample!.stack).length).toBeGreaterThan(7000);
    expect(first!.sample).toMatchObject({ url: "https://app.test/checkout", user_agent: "TestAgent/1.0", tags: { page: "checkout" } });
    expect(first!.sample!.extra).toBeUndefined();
    expect(second!.message.length).toBe(1000);
    expect(second!.sample!.tags).toBeUndefined();
    expect(second!.sample!.extra).toEqual({ ok: true });
  });

  it("groups messages that differ only by numbers", async () => {
    const c = client();

    c.captureMessage("Order 1001 failed");
    c.captureMessage("Order 2002 failed");
    await c.flush();

    expect(items()).toHaveLength(1);
    expect(items()[0]).toMatchObject({ level: "info", count: 2, message: "Order 1001 failed" });
  });

  it("uses an explicit fingerprint", async () => {
    const c = client();

    c.captureException(errorAt("a"), { fingerprint: "same" });
    c.captureException(errorAt("b"), { fingerprint: "same" });
    await c.flush();

    expect(items()).toHaveLength(1);
  });
});

describe("browser", () => {
  function fakeWindow() {
    const win = new EventTarget() as EventTarget & { document: EventTarget & { visibilityState: string }; navigator: { sendBeacon: ReturnType<typeof vi.fn> } };
    win.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
    win.navigator = { sendBeacon: vi.fn(() => true) };

    return win;
  }

  function hide(win: ReturnType<typeof fakeWindow>) {
    win.document.visibilityState = "hidden";
    win.document.dispatchEvent(new Event("visibilitychange"));
  }

  it("captures error and unhandledrejection events", async () => {
    const c = client();
    const win = fakeWindow();
    installBrowserHooks(c, win as unknown as Window);

    win.dispatchEvent(Object.assign(new Event("error"), { error: errorAt("render"), message: "boom" }));
    win.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: errorAt("load", "rejected") }));
    win.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: "plain string" }));
    await c.flush();

    expect(items().map((item) => item.message)).toEqual(["boom", "rejected", "plain string"]);
  });

  it("installs nothing on a page in a skipped environment", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const win = fakeWindow();
    const listen = [vi.spyOn(win, "addEventListener"), vi.spyOn(win.document, "addEventListener")];
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", win.document);
    const pageFetch = globalThis.fetch;

    expect(init({ endpoint: ENDPOINT, key: KEY, environment: "development" })).toBeNull();
    expect(listen.map((spy) => spy.mock.calls.length)).toEqual([0, 0]);
    expect(globalThis.fetch).toBe(pageFetch);

    clients.push(init({ endpoint: ENDPOINT, key: KEY, environment: "production" })!);
    expect(listen[0]!.mock.calls.length).toBeGreaterThan(0);
    info.mockRestore();
  });

  it("sends one beacon under 60 KB on page hide, dropping samples first", async () => {
    const c = client();
    const win = fakeWindow();
    installBrowserHooks(c, win as unknown as Window);

    for (let n = 0; n < 30; n += 1) {
      const error = errorAt(`fn${n}`);
      error.stack = `${error.stack}\n${"x".repeat(9000)}`;
      c.captureException(error);
    }

    vi.setSystemTime(performance.timeOrigin + 3_600_000);
    hide(win);

    expect(win.navigator.sendBeacon).toHaveBeenCalledTimes(1);
    const [url, blob] = win.navigator.sendBeacon.mock.calls[0]! as [string, Blob];
    expect(url).toBe(`${ENDPOINT}?key=${KEY}`);
    expect(blob.type).toBe("text/plain");
    expect(blob.size).toBeLessThanOrEqual(60_000);
    const body = JSON.parse(await blob.text());
    expect(body.age).toBe(3_600_000);
    expect(body.items).toHaveLength(30);
    expect(body.items.some((item: SentItem) => item.sample === undefined)).toBe(true);

    await c.flush();
    expect(sent).toHaveLength(0);
  });

  it("sends no beacon while backing off", async () => {
    const c = client();
    const win = fakeWindow();
    installBrowserHooks(c, win as unknown as Window);
    respond = () => new Response("{}", { status: 429, headers: { "Retry-After": "60" } });

    c.captureException(errorAt("render"));
    await c.flush();
    hide(win);

    expect(win.navigator.sendBeacon).not.toHaveBeenCalled();
  });

  it("keeps the items when the beacon is refused", async () => {
    const c = client();
    const win = fakeWindow();
    win.navigator.sendBeacon = vi.fn(() => false);
    installBrowserHooks(c, win as unknown as Window);

    c.captureException(errorAt("render"));
    hide(win);
    await c.flush();

    expect(items()).toHaveLength(1);
  });
});

describe("console capture", () => {
  it("turns console.error and console.warn into events and still prints", async () => {
    const c = client();
    const error = vi.fn();
    const warn = vi.fn();
    const fakeConsole = { error, warn } as unknown as Console;
    const uninstall = installConsoleCapture(c, fakeConsole);

    fakeConsole.error("failed to load", 42);
    fakeConsole.warn(errorAt("slow", "slow call"));
    await c.flush();

    expect(error).toHaveBeenCalledWith("failed to load", 42);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(items().map((item) => [item.level, item.message])).toEqual([
      ["error", "failed to load 42"],
      ["warning", "slow call"],
    ]);

    uninstall();
    expect(fakeConsole.error).toBe(error);
  });
});

describe("node", () => {
  function fakeProcess() {
    const proc = new EventEmitter() as EventEmitter & { exit: ReturnType<typeof vi.fn>; stderr: { write: ReturnType<typeof vi.fn> } };
    proc.exit = vi.fn();
    proc.stderr = { write: vi.fn() };

    return proc;
  }

  it("captures an uncaught exception, flushes, prints it and exits with 1", async () => {
    const c = client();
    const proc = fakeProcess();
    installNodeHooks(c, proc as unknown as NodeProcess);

    proc.emit("uncaughtException", errorAt("crash", "fatal"));
    await vi.advanceTimersByTimeAsync(0);

    expect(items()).toHaveLength(1);
    expect(items()[0]!.message).toBe("fatal");
    expect(String(proc.stderr.write.mock.calls[0]![0])).toContain("at crash");
    expect(proc.exit).toHaveBeenCalledWith(1);
  });

  it("does the same for an unhandled rejection", async () => {
    const c = client();
    const proc = fakeProcess();
    installNodeHooks(c, proc as unknown as NodeProcess);

    proc.emit("unhandledRejection", errorAt("load", "rejected"), Promise.resolve());
    await vi.advanceTimersByTimeAsync(0);

    expect(items()[0]!.message).toBe("rejected");
    expect(proc.exit).toHaveBeenCalledWith(1);
  });

  it("does not exit when the app has its own handler", async () => {
    const c = client();
    const proc = fakeProcess();
    installNodeHooks(c, proc as unknown as NodeProcess);
    proc.on("uncaughtException", () => {});

    proc.emit("uncaughtException", errorAt("crash"));
    await vi.advanceTimersByTimeAsync(0);

    expect(items()).toHaveLength(1);
    expect(proc.exit).not.toHaveBeenCalled();
    expect(proc.stderr.write).not.toHaveBeenCalled();
  });

  it("exits after 2 seconds when the flush hangs", async () => {
    const c = client();
    const proc = fakeProcess();
    installNodeHooks(c, proc as unknown as NodeProcess);
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));

    proc.emit("uncaughtException", errorAt("crash"));
    await vi.advanceTimersByTimeAsync(1999);
    expect(proc.exit).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(proc.exit).toHaveBeenCalledWith(1);
  });

  it("flushes on beforeExit", async () => {
    const c = client();
    const proc = fakeProcess();
    installNodeHooks(c, proc as unknown as NodeProcess);

    c.captureMessage("bye");
    proc.emit("beforeExit", 0);
    await vi.advanceTimersByTimeAsync(0);

    expect(items()).toHaveLength(1);
  });

  it("removes its listeners on close", () => {
    const c = client();
    const proc = fakeProcess();
    const uninstall = installNodeHooks(c, proc as unknown as NodeProcess);

    uninstall();

    expect(proc.listenerCount("uncaughtException")).toBe(0);
    expect(proc.listenerCount("unhandledRejection")).toBe(0);
    expect(proc.listenerCount("beforeExit")).toBe(0);
  });
});

describe("safety", () => {
  it("never throws into the host app", async () => {
    const c = client();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const hostile = {
      get stack(): string {
        throw new Error("getter");
      },
      get message(): string {
        throw new Error("getter");
      },
    };

    expect(() => c.captureException(undefined)).not.toThrow();
    expect(() => c.captureException(null)).not.toThrow();
    expect(() => c.captureException(42)).not.toThrow();
    expect(() => c.captureException({})).not.toThrow();
    expect(() => c.captureException(hostile)).not.toThrow();
    expect(() => c.captureException(errorAt("x"), { extra: circular })).not.toThrow();
    expect(() => c.captureMessage(undefined as unknown as string)).not.toThrow();
    expect(() => c.captureMessage("x", "fatal" as never)).not.toThrow();

    vi.stubGlobal("fetch", () => {
      throw new Error("sync failure");
    });
    await expect(c.flush()).resolves.toBeUndefined();

    vi.stubGlobal("fetch", undefined);
    await expect(c.flush()).resolves.toBeUndefined();
  });

  it("works without navigator or location", async () => {
    vi.stubGlobal("navigator", undefined);
    vi.stubGlobal("location", undefined);
    const c = client();

    c.captureException(errorAt("render"));
    await c.flush();

    expect(items()).toHaveLength(1);
  });

  it("ignores init with bad options", async () => {
    expect(() => init(undefined as never)).not.toThrow();
    expect(init({ endpoint: "", key: KEY })).toBeNull();
    expect(init({ endpoint: ENDPOINT, key: "" })).toBeNull();
    expect(() => captureException(new Error("no client"))).not.toThrow();
    await expect(flush()).resolves.toBeUndefined();
  });

  // Everything that a client installs.
  const hooks = () => [
    vi.getTimerCount(), process.listenerCount("uncaughtException"), process.listenerCount("unhandledRejection"), console.error, console.warn,
  ];

  it.each(["development", "dev", "local", "test"])("sends and installs nothing in %s", async (environment) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const before = hooks();

    expect(init({ endpoint: ENDPOINT, key: KEY, environment, captureConsole: true })).toBeNull();
    captureException(errorAt("render"));
    await flush();

    expect(sent).toHaveLength(0);
    expect(hooks()).toEqual(before);
    expect(info.mock.calls).toEqual([[`Ooops! sends nothing, because the environment is "${environment}".`]]);
    info.mockRestore();
  });

  it("stops an earlier client when the new environment is skipped", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const before = hooks();
    clients.push(init({ endpoint: ENDPOINT, key: KEY, environment: "production", captureConsole: true })!);
    expect(hooks().every((hook, index) => hook !== before[index])).toBe(true);
    init({ endpoint: ENDPOINT, key: KEY, environment: "development" });
    expect(hooks()).toEqual(before);
    captureException(errorAt("render"));
    await flush();

    expect(sent).toHaveLength(0);
    info.mockRestore();
  });

  it.each([
    ["production", undefined, true],
    ["staging", undefined, true],
    [undefined, undefined, true],
    ["development", [], true],
    ["development", ["staging"], true],
    ["staging", ["staging"], false],
  ])("in %s with skipEnvironments %j sends: %s", async (environment, skipEnvironments, sends) => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const c = init({ endpoint: ENDPOINT, key: KEY, environment, skipEnvironments, captureUnhandled: false });

    if (c) {
      clients.push(c);
    }

    captureException(errorAt("render"));
    await flush();

    expect(sent).toHaveLength(sends ? 1 : 0);
    info.mockRestore();
  });

  it("routes module-level calls to the initialised client", async () => {
    const c = init({ endpoint: ENDPOINT, key: KEY, captureUnhandled: false });
    clients.push(c!);

    captureException(errorAt("render"));
    await flush();

    expect(items()).toHaveLength(1);
  });
});

describe("breadcrumbs and display", () => {
  it("retains a bounded snapshot of the first event and respects opt-outs", async () => {
    const c = client();

    for (let i = 0; i < 35; i += 1) {
      c.addBreadcrumb("step " + i);
    }

    c.captureException(errorAt("render"));
    c.addBreadcrumb("after");
    c.captureException(errorAt("render"));
    await c.flush();
    const steps = items()[0]!.sample!.breadcrumbs as { message: string }[];
    expect(steps).toHaveLength(15);
    expect(steps[0]!.message).toBe("step 20");
    expect(steps.at(-1)!.message).toBe("step 34");
    const disabled = client({ breadcrumbs: false });
    disabled.addBreadcrumb("secret");
    disabled.captureException(errorAt("other"));
    await disabled.flush();
    expect(items()[1]!.sample!.breadcrumbs).toBeUndefined();
  });

  it("bounds multibyte steps and keeps a stack when context is large", async () => {
    const c = client();

    for (let i = 0; i < 20; i += 1) {
      c.addBreadcrumb("🐛".repeat(160));
    }

    const error = errorAt("render");
    error.stack += "x".repeat(9000);
    c.captureException(error, { extra: { a: "x".repeat(4000) }, tags: { b: "x".repeat(4000) } });
    await c.flush();
    const sample = items()[0]!.sample!;
    expect(new TextEncoder().encode(JSON.stringify(sample)).byteLength).toBeLessThanOrEqual(8192);
    expect(new TextEncoder().encode(JSON.stringify(sample.breadcrumbs)).byteLength).toBeLessThanOrEqual(2400);
    expect(String(sample.stack)).toContain("at render");
  });

  it("records browser actions without console content, click text, query, fragment or ingest calls, and unhooks", async () => {
    class ClickTarget extends EventTarget {
      localName = "button";
      textContent = "private text";
      closest() {
        return this;
      }
    }

    const pushState = vi.fn();
    const warn = vi.fn();
    const failed = new Error("private message");
    const original = vi.fn(async (path: string) => {
      if (path === "/reject") {
        throw failed;
      }

      return new Response(null, { status: 503 });
    });
    const win = Object.assign(new ClickTarget(), {
      innerWidth: 600, innerHeight: 900, screen: { width: 1024, height: 768 },
      history: { pushState }, console: { warn }, fetch: original,
      location: { href: "https://shop.test/cart?private#private" },
    });
    vi.stubGlobal("window", win);
    vi.stubGlobal("Element", ClickTarget);
    const c = client();
    const other = client();
    other.close();
    win.location.href = "https://shop.test/checkout?private";
    win.history.pushState();
    win.dispatchEvent(new Event("click"));
    win.console.warn("private warning");
    await win.fetch("/order?private");
    await win.fetch(ENDPOINT + "?key=private");
    await win.fetch("/api/ingest?private");
    await expect(win.fetch("/reject")).rejects.toBe(failed);
    c.captureMessage("test");
    await c.flush();
    const sample = items()[0]!.sample!;
    expect(sample.display).toEqual({ viewport: [600, 900], screen: [1024, 768] });
    expect((sample.breadcrumbs as { message: string }[]).map(s => s.message)).toEqual([
      "/cart", "/checkout", "button", "console.warn", "GET /order · 503", "GET /api/ingest · 503", "GET /reject · failed",
    ]);
    expect(JSON.stringify(sample)).not.toContain("private");
    expect(warn).toHaveBeenCalledWith("private warning");
    expect(pushState).toHaveBeenCalledTimes(1);
    c.close();
    expect(win.fetch).toBe(original);
    expect(win.history.pushState).toBe(pushState);
    expect(win.console.warn).toBe(warn);
    const disabled = client({ captureDisplay: false, breadcrumbs: false });
    disabled.captureMessage("another");
    await disabled.flush();
    expect(items()[1]!.sample?.display).toBeUndefined();
    expect(win.fetch).toBe(original);
  });
});

it("retires hooks retained by third-party wrappers across repeated browser initialization", async () => {
  const win = Object.assign(new EventTarget(), {
    history: { pushState: () => {} }, console: { warn: () => {} },
    fetch: async (_path: string) => new Response(null, { status: 500 }),
    location: { href: "https://shop.test/" },
  });
  vi.stubGlobal("window", win);

  for (let i = 0; i < 3; i += 1) {
    const c = client();
    const { fetch } = win;
    const { warn } = win.console;
    const { pushState } = win.history;
    win.fetch = path => fetch(path);
    win.history.pushState = () => pushState();
    win.console.warn = () => warn();
    c.close();
  }

  const c = client();
  await win.fetch("/failed");
  win.history.pushState();
  win.console.warn();
  c.captureMessage("test");
  await c.flush();
  const steps = items()[0]!.sample!.breadcrumbs as { message: string }[];
  expect(steps.map(step => step.message)).toEqual(["/", "GET /failed · 500", "/", "console.warn"]);
});

it("uses the document base at fetch start even after navigation", async () => {
  let finish!: (response: Response) => void;
  const win = Object.assign(new EventTarget(), {
    location: { href: "https://shop.test/cart/" },
    document: { baseURI: "https://shop.test/api/" },
    fetch: (_path: string) => new Promise<Response>(resolve => {
      finish = resolve;
    }),
  });
  vi.stubGlobal("window", win);
  const c = client();
  const pending = win.fetch("order?private");
  win.document.baseURI = win.location.href = "https://shop.test/checkout/";
  finish(new Response(null, { status: 500 }));
  await pending;
  c.captureMessage("test");
  await c.flush();
  expect(items()[0]!.sample!.breadcrumbs).toMatchObject([{ message: "/cart/" }, { message: "GET /api/order · 500" }]);
});

describe("error causes", () => {
  const stackOf = async (error: unknown, options?: Parameters<Client["captureException"]>[1]) => {
    const c = client();
    c.captureException(error, options);
    await c.flush();

    return String(items()[0]!.sample!.stack);
  };
  const withCause = (error: Error, cause: unknown) => Object.assign(error, { cause });

  it("adds each cause with its frames below the stack", async () => {
    const root = errorAt("connect", "connection\n  refused", "SocketError");
    const stack = await stackOf(withCause(errorAt("checkout", "Checkout failed"), withCause(errorAt("request", "fetch failed", "TypeError"), root)));

    expect(stack.split("\n").map((line) => line.trim().replace(/ \(.*/, ""))).toEqual([
      "Error: Checkout failed", "at checkout", "at main",
      "Caused by: TypeError: fetch failed", "at request", "at main",
      "Caused by: SocketError: connection refused", "at connect", "at main",
    ]);
  });

  it("groups by the error itself, not by its cause", async () => {
    const c = client();
    c.captureException(errorAt("checkout"));
    c.captureException(withCause(errorAt("checkout"), errorAt("request")));
    await c.flush();

    expect(items()).toHaveLength(1);
    expect(items()[0]!.count).toBe(2);
  });

  it("adds the errors of an AggregateError, and stops at 5", async () => {
    const errors = Array.from({ length: 9 }, (_, index) => errorAt(`try${index}`, `attempt ${index}`));
    const stack = await stackOf(withCause(errorAt("request", "fetch failed"), Object.assign(errorAt("dial", "", "AggregateError"), { errors })));

    expect(stack).toContain("Caused by: Error: attempt 0");
    expect(stack.match(/Caused by: /g)).toHaveLength(5);
  });

  it("reads causes that are not errors, circular or without a stack", async () => {
    expect(await stackOf(withCause(errorAt("a"), "timeout"))).toMatch(/\nCaused by: Error: timeout$/);
    sent = [];
    expect(await stackOf(withCause(errorAt("b"), { code: "E42" }))).toMatch(/\nCaused by: Error: code: E42$/);
    sent = [];
    const loop = errorAt("c");
    expect(await stackOf(withCause(loop, loop))).not.toContain("Caused by");
    sent = [];
    expect(await stackOf(withCause(Object.assign(errorAt("d", "no trace"), { stack: undefined }), "timeout"))).toBe("Error: no trace\nCaused by: Error: timeout");
  });

  it("does not read a field `errors` of other errors", async () => {
    const invalid = Object.assign(errorAt("save", "Invalid form", "ValidationError"), { errors: [{ input: "private" }, new Error("private")] });

    expect(await stackOf(withCause(errorAt("submit"), invalid))).not.toContain("private");
  });

  it("reads only the simple fields of an object, so that a big one costs little", async () => {
    let visits = 0;
    let node: object = { get leaf() { visits += 1; return "x"; } };

    for (let level = 0; level < 25; level += 1) {
      node = { a: node, b: node };
    }

    expect(await stackOf(withCause(errorAt("render"), { code: 42, node }))).toMatch(/Caused by: Error: code: 42$/);
    expect(visits).toBe(0);
  });

  it("keeps the readable causes next to one that cannot be read", async () => {
    const errors: unknown[] = [errorAt("one", "first"), null, "timeout", "timeout"];
    Object.defineProperty(errors, 1, { get() { throw new Error("no"); } });
    const stack = await stackOf(Object.assign(errorAt("render", "all failed", "AggregateError"), { errors, cause: errorAt("two", "direct") }));

    expect(stack.match(/Caused by: .*/g)).toEqual(["direct", "first", "timeout", "timeout"].map((message) => `Caused by: Error: ${message}`));

    sent = [];
    const { proxy, revoke } = Proxy.revocable([], {});
    revoke();
    expect(await stackOf(Object.assign(errorAt("paint", "all failed", "AggregateError"), { errors: proxy }))).toContain("at paint");
  });

  const sampleBytes = () => new TextEncoder().encode(JSON.stringify(items()[0]!.sample)).byteLength;
  const long = (error: Error, frames: number) => {
    error.stack += `\n    at deep (https://app.test/assets/${"x".repeat(60)}.js:1:1)`.repeat(frames);

    return error;
  };

  it("shares the sample between a long stack and all its causes, in whole lines", async () => {
    const errors = Array.from({ length: 5 }, (_, index) => long(errorAt(`try${index}`, `attempt ${index}`), 50));
    const stack = await stackOf(Object.assign(long(errorAt("render", "failed", "AggregateError"), 400), { errors }), { extra: { text: "y".repeat(3500) } });

    expect(sampleBytes()).toBeLessThanOrEqual(8192);
    expect(sampleBytes()).toBeGreaterThan(7900);
    expect(stack).toContain("at render");

    for (let index = 0; index < 5; index += 1) {
      expect(stack).toContain(`Caused by: Error: attempt ${index}\n    at try${index} (`);
    }

    for (const line of stack.split("\n")) {
      expect(line).toMatch(/^Caused by: |^AggregateError: |:\d+:\d+\)$/);
    }
  });

  it.each(["\u0001", "\u4f60", "x\n"])("keeps the frames and the cause next to a long message of %j", async (character) => {
    const error = withCause(errorAt("render", character.repeat(3000)), errorAt("connect", character.repeat(3000)));
    const stack = await stackOf(error, { extra: { text: "\u4f60".repeat(1300) } });

    expect(sampleBytes()).toBeLessThanOrEqual(8192);
    expect(stack).toContain("\n    at render");
    expect(stack).toContain("\n    at connect");
    expect(Math.max(...stack.split("\n").map((line) => line.length))).toBeLessThanOrEqual(1000);
  });
});

describe("page visits", () => {
  it("count the first event of each kind on a page, also after a failed send", async () => {
    vi.stubGlobal("document", {});
    const c = client({ breadcrumbs: false, captureDisplay: false });
    c.captureException(errorAt("render"));
    c.captureException(errorAt("render"));
    respond = () => new Response(null, { status: 503 });
    await c.flush();
    c.captureException(errorAt("render"));
    c.captureException(errorAt("paint"));
    respond = () => new Response("{}", { status: 202 });
    vi.setSystemTime(NOON + 60_000);
    await c.flush();
    c.captureException(errorAt("render"));
    await c.flush();

    expect(sent.map(({ body }) => body.items.map(({ count, visits }) => [count, visits]))).toEqual([[[2, 1]], [[3, 1], [1, 1]], [[1, 0]]]);
  });

  it("count a page once when the app starts the client again, and once for each tracker", async () => {
    vi.stubGlobal("document", {});

    for (const endpoint of [ENDPOINT, ENDPOINT, "https://other.test/api/ingest"]) {
      const c = client({ endpoint, breadcrumbs: false, captureDisplay: false });
      c.captureException(errorAt("restart"));
      await c.flush();
      c.close();
    }

    expect(items().map(({ visits }) => visits)).toEqual([1, 0, 1]);
  });

  it("stay together when the same error comes while a send fails", async () => {
    vi.stubGlobal("document", {});
    const c = client({ breadcrumbs: false, captureDisplay: false });
    c.captureException(errorAt("inflight"));
    respond = () => {
      c.captureException(errorAt("inflight"));

      return new Response(null, { status: 503 });
    };
    await c.flush();
    respond = () => new Response("{}", { status: 202 });
    vi.setSystemTime(NOON + 60_000);
    await c.flush();

    expect(sent[1]!.body.items).toMatchObject([{ count: 2, visits: 1 }]);
  });

  it("are not sent by a server", async () => {
    const c = client();
    c.captureException(errorAt("render"));
    await c.flush();

    expect(items()[0]).not.toHaveProperty("visits");
  });
});

describe("reports of a job", () => {
  const report = async (c: Client, name = "digest", every = 1440) => {
    const done = c.checkIn(name, every);
    await vi.runAllTimersAsync();
    await done;
  };

  it("go out at once, without errors that wait", async () => {
    const c = client();
    c.captureMessage("waiting");
    c.close();
    await report(c);

    expect(sent.map(({ body }) => body)).toEqual([{ release: "1.2.3", environment: "test", sdk: expect.any(String), job: { name: "digest", every: 1440 } }]);
  });

  it("are tried three times", async () => {
    const c = client();
    c.close();
    respond = (call) => (call === 1 ? new Response(null, { status: 503 }) : call === 2 ? Promise.reject(new Error("offline")) : new Response("{}", { status: 202 }));
    await report(c);
    expect(sent).toHaveLength(3);

    respond = () => new Response(null, { status: 503 });
    await report(c);
    expect(sent).toHaveLength(6);
  });

  it("are not repeated when they are refused, and say so", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const c = client({ captureConsole: true });
    respond = () => new Response(null, { status: 400 });
    const done = c.checkIn("digest", 1);
    await done;
    await c.flush();
    c.close();
    expect(sent).toHaveLength(1);
    expect(info).toHaveBeenCalledWith('Ooops! refused the report of the job "digest" (400).');
    info.mockRestore();
  });

  it("need an init that sends", async () => {
    init({ endpoint: "", key: "" });
    await checkIn("digest", 1440);
    expect(sent).toEqual([]);
    init({ endpoint: ENDPOINT, key: KEY, captureUnhandled: false })!.close();
    await checkIn("digest", 1440);
    expect(sent).toHaveLength(1);
  });
});

it("names its own version", () => {
  expect(SDK_NAME).toBe(`ooops-js/${version}`);
});
