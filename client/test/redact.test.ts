import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "../src/index";
import { redactFrames, redactText } from "../src/redact";

describe("redactText", () => {
  it.each([
    ["Cannot read properties of undefined (reading 'price')", "Cannot read properties of undefined (reading 'price')"],
    ["undefined is not an object (evaluating 'a.price')", "undefined is not an object (evaluating 'a.price')"],
    ["Can't find variable: foo", "Can't find variable: foo"],
    ["Failed to fetch", "Failed to fetch"],
    ["Could not open \"Budi.jpg\" and 'Ani'", "Could not open <text> and <text>"],
    ["Deleted “My preset”.", "Deleted <text>."],
    ["Open https://a.test/id/?q=Budi#plan=x now", "Open <url> now"],
    ["Bad image data:image/png;base64,AAAA", "Bad image <url>"],
    ["No user budi@example.test", "No user <email>"],
    ["Saved 125000 for 2018-01", "Saved <n> for <n>-<n>"],
    [`Unexpected token 'b', "{"birth":"2018-01"... is not valid JSON`, "Unexpected token <text>, <text> is not valid JSON"],
    [`Unexpected token 'b', ..."name": Budi, "x": 1"... is not valid JSON`, "Unexpected token <text>, <text> is not valid JSON"],
    [`"Budi, Ani" is not valid JSON`, "<text> is not valid JSON"],
    [`Bad name "Budi and Ani`, "Bad name <text>"],
  ])("%s", (message, expected) => {
    expect(redactText(message)).toBe(expected);
  });

  it("hides a quoted text that is longer than the message can be", () => {
    expect(redactText(`Bad "${"Budi ".repeat(5000)}"`)).toBe("Bad <text>");
  });
});

it("keeps the position of a frame, without the query and fragment", () => {
  expect(redactFrames([
    "    at open (https://a.test/js/app.js?v=1#x:10:5)",
    "    at https://a.test/id/?sekolah=abc#plan=c2Vj:3:7",
    "    at Foo.#bar (https://a.test/app.js:1:2)",
    "save@https://a.test/users/budi@example.test/app.js?x:1:2",
    "    at home with Budi",
    "    at Array.map (<anonymous>)",
  ])).toEqual([
    "    at open (https://a.test/js/app.js:10:5)",
    "    at https://a.test/id/:3:7",
    "    at Foo.#bar (https://a.test/app.js:1:2)",
    "save@https://a.test/users/<email>/app.js:1:2",
    "    at Array.map (<anonymous>)",
  ]);
});

describe("a client with redact", () => {
  const bodies: string[] = [];
  let client: Client;

  beforeEach(() => {
    bodies.length = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));

      return new Response("{}", { status: 202 });
    }));
    vi.stubGlobal("location", { href: "https://a.test/u/SECRET@example.test?q=SECRET#plan=SECRET" });
    client = new Client({ endpoint: "https://errors.test/api/ingest", key: "k", captureUnhandled: false, redact: true });
  });

  afterEach(() => {
    client.close();
    vi.unstubAllGlobals();
  });

  it("sends nothing private from any part of an error, and keeps what finds the bug", async () => {
    const secret = 'plan "SECRET" at https://a.test/#SECRET';
    const error = new TypeError(secret, { cause: { child: "SECRET" } });
    error.stack = `TypeError: ${secret}\n    at open (https://a.test/js/app.js?x=SECRET:10:5)`;
    const nested = new Error("outer", { cause: new RangeError(secret, { cause: "'SECRET'" }) });
    const changed = new Error(`first\n    at home with SECRET\n"SECRET"`);
    changed.message = "Changed later";

    for (const value of [error, nested, changed, { name: "SECRET", child: "SECRET" }, { child: "SECRET" }, "'SECRET'", new AggregateError([error], secret)]) {
      client.captureException(value);
    }

    client.captureMessage(secret);
    client.addBreadcrumb("/u/SECRET@example.test", "navigation");
    client.captureException(new Error("after the step"));
    await client.flush();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).not.toContain("SECRET");
    const { items } = JSON.parse(bodies[0]!);
    expect(items[0]).toMatchObject({ type: "TypeError", message: "plan <text> at <url>" });
    expect(items[0].sample.stack).toBe("TypeError: plan <text> at <url>\n    at open (https://a.test/js/app.js:10:5)\nCaused by: Error: [object]");
    expect(items[0].sample.url).toBe("https://a.test/u/<email>");
  });
});
