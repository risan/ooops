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
    ["an extension whose message names the app", errorEvent(withStack("at pay@https://app.test/pay.js:1:1", CHROME))],
    ["an extension with built-in frames", errorEvent(withStack("x", CHROME, "    at async Promise.all (index 0)", "    at new Promise (<anonymous>)"))],
    ["evaluated code of an extension", errorEvent(withStack("x", "    at eval (eval at run (chrome-extension://abcdefgh/a.js:1:2), <anonymous>:1:1)"))],
    ["an extension without an error object", errorEvent(null, "x is not defined", "chrome-extension://abcdefgh/a.js")],
    ["a rejection in an extension", Object.assign(new Event("unhandledrejection"), { reason: withStack("x", CHROME) })],
    ["a script of another site", errorEvent(null, "Script error.")],
    ["a harmless resize message", errorEvent(undefined, "ResizeObserver loop completed with undelivered notifications.")],
  ];

  it.each(noise)("leaves out %s, and sends it with captureNoise", async (_name, event) => {
    const win = page();
    vi.stubGlobal("window", win);
    vi.stubGlobal("document", win.document);

    for (const captureNoise of [undefined, true]) {
      const c = client({ captureUnhandled: true, captureNoise });
      win.dispatchEvent(event);
      c.close();
      await c.flush();
      expect(sent).toHaveLength(captureNoise ? 1 : 0);
    }

    // An own rule still counts.
    const strict = client({ captureUnhandled: true, captureNoise: true, ignore: [/./] });
    win.dispatchEvent(event);
    strict.close();
    await strict.flush();
    expect(sent).toHaveLength(1);
  });

  it.each<[string, Event]>([
    ["the app", errorEvent(withStack("x", OWN))],
    ["the app, called through an extension", errorEvent(withStack("Failed to fetch", CHROME, OWN))],
    ["the app, with the address of an extension in its message", errorEvent(withStack("no chrome-extension://abc/x.js", OWN))],
    ["the app at a relative address in Chrome", errorEvent(withStack("x", CHROME, "    at save (/pay.js:3:9)"))],
    ["the app without a folder", errorEvent(withStack("x", CHROME, "    at save (pay.js:3:9)"))],
    ["the app without a function name", errorEvent(withStack("x", CHROME, "    at async https://app.test/pay.js:3:9"))],
    ["the app at a relative address in Firefox", errorEvent(withStack("x", "run@moz-extension://ab/c.js:1:2", "save@/pay.js:3:9"))],
    ["the app in a data address", errorEvent(withStack("x", CHROME, "    at data:text/javascript,x:1:1"))],
    ["the app below more frames than anyone reads", errorEvent(withStack("x", ...Array.from({ length: 400 }, () => CHROME)))],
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

  it("reads a very long line quickly, and no fields of an object", async () => {
    const c = client();
    const win = page();
    const remove = installBrowserHooks(c, win);
    const started = performance.now();
    win.dispatchEvent(errorEvent(withStack("x", `    at ${"a".repeat(16_000)}`)));
    expect(performance.now() - started).toBeLessThan(200);

    const toJSON = vi.fn(() => "private");
    const redacted = client({ redact: true, ignore: ["private"] });
    const removeOther = installBrowserHooks(redacted, win);
    remove();
    win.dispatchEvent(Object.assign(new Event("unhandledrejection"), { reason: { toJSON } }));
    removeOther();
    expect(toJSON).not.toHaveBeenCalled();
    await c.flush();
    await redacted.flush();
    expect(sent.map(({ message }) => message)).toEqual(["x", "[object]"]);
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

  it.each([["boom"], [[undefined]], [[{}, null, ""]]])("still sends errors when the list is %j", async (ignore) => {
    const c = client({ ignore: ignore as string[] });
    c.captureException(new Error("boom"));
    await c.flush();
    expect(sent).toHaveLength(1);
  });

  it("matches with an expression that cannot change", async () => {
    const c = client({ ignore: [Object.freeze(/boom/g)] });
    c.captureException(new Error("boom"));
    c.captureException(new Error("other"));
    await c.flush();
    expect(sent.map(({ message }) => message)).toEqual(["other"]);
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
