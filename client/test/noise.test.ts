import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Options, STALE_FILES, Client } from "../src/index";
import { installBrowserHooks } from "../src/platform";

let sent: { type?: string; message: string }[];
let clients: Client[];

function client(options: Partial<Options> = {}): Client {
  const created = new Client({ endpoint: "https://snag.test/api/ingest", key: "k", captureUnhandled: false, breadcrumbs: false, ...options });
  clients.push(created);

  return created;
}

beforeEach(() => {
  sent = [];
  clients = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    sent.push(...JSON.parse(String(init.body)).items);

    return new Response("{}", { status: 202 });
  }));
});

afterEach(() => {
  clients.forEach((created) => created.close());
  vi.unstubAllGlobals();
});

function page() {
  return Object.assign(new EventTarget(), { document: new EventTarget(), navigator: {} }) as unknown as Window;
}

function withStack(message: string, ...frames: string[]): Error {
  const error = new TypeError(message);
  error.stack = [`TypeError: ${message}`, ...frames].join("\n");

  return error;
}

function errorEvent(error: unknown, message = "", filename = ""): Event {
  return Object.assign(new Event("error"), { error, message, filename });
}

const CHROME = "    at run (chrome-extension://abcdefgh/content.js:1:20)";
const OWN = "    at pay (https://app.test/pay.js:3:9)";

describe("unhandled errors that are not from the app", () => {
  const noise: [string, Event][] = [
    ["an extension in Chrome", errorEvent(withStack("x", CHROME, "    at <anonymous>"))],
    ["an extension in Firefox", errorEvent(withStack("x", "run@moz-extension://ab-cd/content.js:1:20"))],
    ["an extension in Safari", errorEvent(withStack("x", "run@webkit-masked-url://hidden/:1:20"))],
    ["an extension without an error object", errorEvent(null, "x is not defined", "chrome-extension://abcdefgh/a.js")],
    ["a rejection in an extension", Object.assign(new Event("unhandledrejection"), { reason: withStack("x", CHROME) })],
    ["a script of another site", errorEvent(null, "Script error.")],
    ["a harmless resize message", errorEvent(undefined, "ResizeObserver loop completed with undelivered notifications.")],
  ];

  it.each(noise)("leaves out %s, and sends it with captureNoise", async (_name, event) => {
    for (const captureNoise of [false, true]) {
      const c = client();
      const win = page();
      const remove = installBrowserHooks(c, win, captureNoise);
      win.dispatchEvent(event);
      remove();
      await c.flush();
      expect(sent).toHaveLength(captureNoise ? 1 : 0);
    }
  });

  it.each<[string, Event]>([
    ["the app", errorEvent(withStack("x", OWN))],
    ["the app, called through an extension", errorEvent(withStack("Failed to fetch", CHROME, OWN))],
    ["the app, with the address of an extension in its message", errorEvent(withStack("no chrome-extension://abc/x.js", OWN))],
    ["the app, without a stack", errorEvent(null, "x is not defined", "https://app.test/a.js")],
    ["the app, with a value that is not an error", Object.assign(new Event("unhandledrejection"), { reason: undefined })],
    ["an unreadable value", Object.assign(new Event("unhandledrejection"), { reason: new Proxy({}, { get() { throw new Error("no"); } }) })],
  ])("sends an error of %s", async (_name, event) => {
    const c = client();
    const win = page();
    const remove = installBrowserHooks(c, win);
    win.dispatchEvent(event);
    remove();
    await c.flush();
    expect(sent).toHaveLength(1);
  });

  it("sends what the app reports itself", async () => {
    const c = client();
    c.captureException(withStack("x", CHROME));
    await c.flush();
    expect(sent).toHaveLength(1);
  });
});

describe("ignore", () => {
  it("matches texts and expressions against the type and the message", async () => {
    const c = client({ ignore: ["TypeError: Load failed", /^Error: quota/gi, ""] });

    for (let round = 0; round < 2; round += 1) {
      c.captureException(withStack("Load failed", OWN));
      c.captureException(new Error("Quota reached"));
    }

    c.captureException(new Error("Load failed"));
    await c.flush();
    expect(sent.map(({ message }) => message)).toEqual(["Load failed"]);
  });

  it("matches messages, and sees the text that redact removes", async () => {
    const c = client({ redact: true, ignore: [/user "Bob"/] });
    c.captureMessage('No user "Bob"');
    c.captureException(new Error('No user "Bob"'));
    c.captureMessage('No user "Ann"');
    await c.flush();
    expect(sent.map(({ message }) => message)).toEqual(["No user <text>"]);
  });

  it("still sends errors when the list is wrong", async () => {
    const c = client({ ignore: "boom" as unknown as string[] });
    c.captureException(new Error("boom"));
    await c.flush();
    expect(sent).toHaveLength(1);
  });

  it.each([
    "Failed to fetch dynamically imported module: https://app.test/a.js",
    "error loading dynamically imported module: https://app.test/a.js",
    "Importing a module script failed.",
    "Unable to preload CSS for /_astro/a.css",
    "Loading chunk 12 failed.",
  ])("knows the missing file in: %s", (message) => {
    expect(message).toMatch(STALE_FILES);
    expect("Failed to fetch").not.toMatch(STALE_FILES);
  });
});
