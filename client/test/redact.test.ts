import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "../src/index";
import { redactFrames, redactName, redactPath, redactText } from "../src/redact";

describe("redactText keeps", () => {
  it.each([
    "Cannot read properties of undefined (reading 'price')",
    "undefined is not an object (evaluating 'a.price')",
    `can't access property "price", a.plan is undefined`,
    "Can't find variable: foo",
    "a.map is not a function",
    "Failed to fetch",
    "The user's plan doesn't load",
  ])("%s", (message) => {
    expect(redactText(message)).toBe(message);
  });
});

describe("redactText hides", () => {
  it.each([
    [`Could not open "Budi.jpg" and 'Ani'`, "Could not open <text>"],
    ["Failed reading 'Budi.jpg'", "Failed reading <text>"],
    ["Cannot read properties of undefined (reading 'Budi.jpg')", "Cannot read properties of undefined (reading <text>)"],
    ["Bad file 'O'Brien.jpg'", "Bad file <text>"],
    [`Bad "He said "hi" to Budi" now`, "Bad <text> now"],
    [String.raw`Bad "a \"b\" Budi`, "Bad <text>"],
    [`Bad "a" for 'Budi`, "Bad <text> for <text>"],
    ["Deleted “My preset”.", "Deleted <text>."],
    ["Failed to execute 'setItem' on 'Storage': Value 'Budi' is too long", "Failed to execute 'setItem' on 'Storage': Value <text> is too long"],
    ["Open https://a.test/photos/family(Budi).jpg#Budi now", "Open <url> now"],
    ["Open /photos#plan=Budi or //a.test/abc#Budi", "Open <url> or <url>"],
    ["Bad image data:image/png;base64,AAAA", "Bad image <url>"],
    [String.raw`No file C:\Photos\Budi.jpg`, "No file <url>"],
    ["No user budi.o'brien@example.test", "No user <email>"],
    ["No user budi%40example.test", "No user <email>"],
    ["Saved 125000 for 2018-01", "Saved <n> for <n>-<n>"],
    [`Unexpected token 'b', "{"birth":"2018-01"... is not valid JSON`, "Unexpected token <text>... is not valid JSON"],
  ])("%s", (message, expected) => {
    expect(redactText(message)).toBe(expected);
  });

  it("a quoted text that is longer than the message can be", () => {
    expect(redactText(`Bad "${"Budi ' ".repeat(5000)}"`)).toBe("Bad <text>");
  });
});

it("keeps only the name of an error that can be a class", () => {
  expect(["TypeError", "budi@example.test", "Budi Santoso", ""].map(redactName)).toEqual(["TypeError", "Error", "Error", "Error"]);
});

it("keeps the names in a path and hides values", () => {
  expect(redactPath("/en/currency/usd-2/")).toBe("/en/currency/usd-2/");
  // Encoded, also in part, twice, or in a way that nobody can read.
  expect(redactPath("/u/%2B62812/%31%32%33/1%32/%62udi/%40budi/a%2Fb/%2531/%FF/%5Cx/%C3%A9")).toBe(
    "/u/<n>/<n>/<n>/%62udi/<email>/<text>/<text>/<text>/<text>/<text>",
  );
  expect(redactPath("/plans/125000/%22Budi.jpg%22/budi@example.test/Budi%20S/+62812?q=Budi#Budi")).toBe("/plans/<n>/<text>/<email>/<text>/<n>");
});

it("builds frames from their known parts", () => {
  const frames = redactFrames([
    "    at open (https://a.test/js/2024/app.B1x_9.js?v=1#x:10:5)",
    `    at https://a.test/id/?q=${"Budi".repeat(2000)}#plan=c2Vj:3:7`,
    "    at async Foo.#bar [as baz] (https://a.test/app.js:1:2)",
    "    at async https://a.test/app.js:1:2",
    "    at fn (/app.js?x=Budi#plan=Budi:1:2)",
    "    at Budi@example.test (https://a.test/app.js:3:4)",
    "    at Array.map (<anonymous>)",
    "fn@/app.js#Budi:3:4",
    "Budi@example.test@https://a.test/users/budi@example.test/app.js:1:2",
    "@https://a.test/app.js:1:2",
    "map@[native code]",
    // Not frames: these can come from a message.
    "    at read (data:text/javascript,Budi:1:9)",
    "    at open 'Budi.jpg':3:4",
    "    at home with Budi",
    "Budi@example.test",
    "",
  ].join("\n"));

  expect(frames).toEqual([
    "    at open (https://a.test/js/2024/app.B1x_9.js:10:5)",
    "    at https://a.test/id/:3:7",
    "    at async Foo.#bar [as baz] (https://a.test/app.js:1:2)",
    "    at https://a.test/app.js:1:2",
    "    at fn (/app.js:1:2)",
    "    at https://a.test/app.js:3:4",
    "    at Array.map (<anonymous>)",
    "fn@/app.js:3:4",
    "@https://a.test/users/<email>/app.js:1:2",
    "@https://a.test/app.js:1:2",
    "map@[native code]",
  ]);
});

describe("a client with redact", () => {
  const FRAME = "at open (https://a.test/js/app.js?x=SECRET:10:5)";
  const CLEAN = "    at open (https://a.test/js/app.js:10:5)";
  let bodies: string[];
  let client: Client;

  beforeEach(() => {
    bodies = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));

      return new Response("{}", { status: 202 });
    }));
    vi.stubGlobal("location", { href: "https://a.test/u/SECRET@example.test/125000?q=SECRET#plan=SECRET" });
    client = new Client({ endpoint: "https://errors.test/api/ingest", key: "k", captureUnhandled: false, redact: true });
  });

  afterEach(() => {
    client.close();
    vi.unstubAllGlobals();
  });

  async function sent() {
    await client.flush();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain("SECRET");
    const { items } = JSON.parse(bodies[0]!);
    expect(items).toHaveLength(1);

    return items[0];
  }

  function errorWith(message: string, cause?: unknown): Error {
    const error = new TypeError(message, { cause });
    error.stack = `TypeError: ${message}\n    ${FRAME}`;

    return error;
  }

  const secret = 'plan "SECRET"\nat https://a.test/#SECRET';
  const title = "TypeError: plan <text> at <url>";
  const named = errorWith("failed");
  named.name = "SECRET@example.test";
  const changed = errorWith("first\n    at SECRET\n'SECRET'");
  changed.message = "Changed later";
  const aggregate = Object.assign(new AggregateError([errorWith(secret)], "many"), { stack: undefined });

  it.each<[string, unknown, string, string | undefined]>([
    ["the message and stack", errorWith(secret), "plan <text> at <url>", `${title}\n${CLEAN}`],
    ["an error behind it", errorWith("outer", errorWith(secret)), "outer", `TypeError: outer\n${CLEAN}\nCaused by: ${title}\n${CLEAN}`],
    ["an object behind it", errorWith("outer", { child: "SECRET", cause: "SECRET" }), "outer", `TypeError: outer\n${CLEAN}\nCaused by: Error: [object]`],
    ["a text behind it", errorWith("outer", "'SECRET'"), "outer", `TypeError: outer\n${CLEAN}\nCaused by: Error: <text>`],
    ["the members of an AggregateError", aggregate, "many", `AggregateError: many\nCaused by: ${title}\n${CLEAN}`],
    ["the name", named, "failed", `Error: failed\n${CLEAN}`],
    ["a stack with another message", changed, "Changed later", `TypeError: Changed later\n${CLEAN}`],
    ["an object", { name: "SECRET", message: "SECRET", stack: "", cause: "SECRET" }, "[object]", undefined],
    ["an object that looks like an AggregateError", { name: "AggregateError", errors: ["SECRET"] }, "[object]", undefined],
    ["a text", "'SECRET'", "<text>", undefined],
  ])("sends nothing private from %s", async (_, value, message, stack) => {
    client.captureException(value);
    const item = await sent();
    expect(item.message).toBe(message);
    expect(item.sample.stack).toBe(stack);
    expect(item.sample.url).toBe("https://a.test/u/<email>/<n>");
  });

  it("groups errors that differ only in private text", async () => {
    for (const name of ["a", "b"]) {
      const error = new Error("boom");
      error.stack = `Error: boom\n    at open (https://a.test/${name}@example.test:10:5)`;
      client.captureException(error);
    }

    expect((await sent()).count).toBe(2);
  });

  it("sends nothing private from messages and own steps", async () => {
    client.addBreadcrumb(`Could not open "SECRET" by SECRET@example.test for 125000`, "SECRET@example.test");
    client.captureMessage(secret);
    const item = await sent();
    expect(item.message).toBe("plan <text>\nat <url>");
    expect(item.sample.breadcrumbs).toMatchObject([{ category: "manual", message: "Could not open <text> by <email> for <n>" }]);
  });
});

it("keeps the shape of the browser's steps and hides values in their paths", async () => {
  const bodies: string[] = [];
  const page = Object.assign(new EventTarget(), {
    location: { href: "https://a.test/u/SECRET@example.test" },
    history: { pushState(this: unknown, _state: unknown, _title: string, url: string) { page.location.href = url; } },
    console: { error() {} },
    fetch: async () => new Response("", { status: 404 }),
  });
  vi.stubGlobal("window", page);
  vi.stubGlobal("location", page.location);
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body));

    return new Response("{}", { status: 202 });
  });
  const client = new Client({ endpoint: "https://errors.test/api/ingest", key: "k", captureUnhandled: false, redact: true });
  page.history.pushState(null, "", "https://a.test/plans/125000/%22SECRET%22/");
  await (page.fetch as typeof fetch)("https://a.test/files/SECRET%20x/7?q=SECRET");
  client.captureMessage("done");
  await client.flush();
  client.close();
  vi.unstubAllGlobals();

  expect(bodies.join()).not.toContain("SECRET");
  const [item] = JSON.parse(bodies[0]!).items;
  expect(item.sample.breadcrumbs.map((step: { message: string }) => step.message)).toEqual(["/u/<email>", "/plans/<n>/<text>/", "GET /files/<text>/<n> · 404"]);
});

describe("a Cloudflare Worker", () => {
  const FRAMES = [
    "    at handlePublic (index.js:5322:11)",
    "    at async Object.fetch (chunk-B1x.mjs:30:1)",
    "    at index.js:9:9",
    "    at D1Database._sendOrThrow (cloudflare-internal:d1-api:140:19)",
  ];
  const PRIVATE = ["    at Budi.Santoso.js:1:2", "    at open (Budi.js:1:2)", "    at cloudflare-internal:reports/Budi:1:2"];

  async function send(error: Error, userAgent = "Cloudflare-Workers"): Promise<{ body: string; stack: string }> {
    let body = "";
    vi.stubGlobal("navigator", { userAgent });
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      body = String(init.body);

      return new Response("{}");
    }));
    const client = new Client({ endpoint: "https://errors.example.com/api/ingest", key: "abc", redact: true, captureUnhandled: false, breadcrumbs: false });
    client.captureException(error);
    await client.flush();
    client.close();

    return { body, stack: JSON.parse(body).items[0].sample.stack ?? "" };
  }

  function errorWith(message: string, stack: string[], options?: ErrorOptions): Error {
    return Object.assign(new Error(message, options), { stack: stack.join("\n") });
  }

  afterEach(() => vi.unstubAllGlobals());

  it("keeps its frames, also of a cause", async () => {
    const cause = errorWith('No "Budi"', ['TypeError: No "Budi"', ...FRAMES]);
    const { body, stack } = await send(errorWith("boom", ["Error: boom", ...FRAMES], { cause }));
    expect(stack.split("\n")).toEqual(["Error: boom", ...FRAMES, "Caused by: Error: No <text>", ...FRAMES]);
    expect(body).not.toContain("Budi");
  });

  it("does not take a line of a message for a frame", async () => {
    const message = `Bad "${PRIVATE.join("\n")}"`;
    const old = `Error: ${message}`;
    const errors = [
      // The message was changed later, or the name holds text.
      errorWith("changed", [old, ...FRAMES]),
      errorWith("", [`Error\n${PRIVATE.join("\n")}`, ...FRAMES]),
      errorWith("changed", [`Error: x\n${PRIVATE.join("\n")}: changed`, ...FRAMES]),
      // Without frames, as with Error.stackTraceLimit = 0.
      errorWith(message, [old]),
      errorWith(message, [old, ...FRAMES]),
    ];

    for (const error of errors) {
      expect((await send(error)).body).not.toContain("Budi");
      expect((await send(new Error("outer", { cause: error }))).body).not.toContain("Budi");
      expect((await send(new AggregateError([error], "outer"))).body).not.toContain("Budi");
    }
  });

  it("does not change what a browser sends", async () => {
    const { stack } = await send(errorWith("boom", ["Error: boom", "    at eval (Private.js:3:8)", "    at run (https://a.test/main.js:10:5)"]), "Mozilla/5.0");
    expect(stack).toBe("Error: boom\n    at run (https://a.test/main.js:10:5)");
  });
});
