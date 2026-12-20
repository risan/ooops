import { describe, expect, it } from "vitest";
import { cleanFileName, fingerprintOf, fnv1a64, normalizeMessage, parseStack } from "../src/fingerprint";

const V8_STACK = `TypeError: x is undefined
    at render (https://app.test/assets/app.3f2a91c.js:10:5)
    at async loadUser (https://app.test/assets/user-BxQ3k9aZ.js?v=2#top:200:17)
    at new Widget (/srv/app/dist/widget.js:3:1)
    at https://app.test/assets/vendor.0a1b2c3d4e.js:1:999
    at Array.map (<anonymous>)
    at main (file:///C:/apps/site/main.mjs:44:2)`;

function withPositions(stack: string, delta: number): string {
  return stack.replace(/:(\d+):(\d+)/g, (_, line, column) => `:${Number(line) + delta}:${Number(column) + delta}`);
}

describe("fnv1a64", () => {
  it("matches the reference FNV-1a 64-bit values", () => {
    expect(fnv1a64("")).toBe("cbf29ce484222325");
    expect(fnv1a64("a")).toBe("af63dc4c8601ec8c");
    expect(fnv1a64("foobar")).toBe("85944171f73967e8");
  });
});

describe("stack parsing", () => {
  it("reads V8 frames with function and file name only", () => {
    expect(parseStack(V8_STACK).slice(0, 5)).toEqual([
      { fn: "render", file: "app.js" },
      { fn: "loadUser", file: "user.js" },
      { fn: "Widget", file: "widget.js" },
      { fn: "", file: "vendor.js" },
      { fn: "Array.map", file: "<anonymous>" },
    ]);
  });

  it("reads Firefox and Safari frames", () => {
    const stack = `render@https://app.test/assets/app.3f2a91c.js:10:5
loadUser/<@https://app.test/assets/user.js:20:1
@https://app.test/assets/main.js:1:1
[native code]`;

    expect(parseStack(stack)).toEqual([
      { fn: "render", file: "app.js" },
      { fn: "loadUser/<", file: "user.js" },
      { fn: "", file: "main.js" },
    ]);
  });

  it("removes hex and Vite build hashes", () => {
    expect(cleanFileName("https://x.test/a/app.3f2a91c.js?x=1#y")).toBe("app.js");
    expect(cleanFileName("chunk-4f9e2a7b.js")).toBe("chunk.js");
    expect(cleanFileName("index-BxQ3k9aZ.js")).toBe("index.js");
    expect(cleanFileName("index-Cq_1-2Zz.mjs")).toBe("index.mjs");
    expect(cleanFileName("/srv/app/server.js")).toBe("server.js");
  });

  it("removes Astro dot-separated build hashes", () => {
    expect(cleanFileName("dividend-setting.zgMZs48Q.js")).toBe("dividend-setting.js");
    expect(cleanFileName("index.astro_astro_type_script_index_0_lang.3jf2fhET.js")).toBe(
      "index.astro_astro_type_script_index_0_lang.js",
    );
    expect(cleanFileName("widget.CVbQfNVr.cjs")).toBe("widget.cjs");
  });

  it("keeps names whose suffix has no digit", () => {
    expect(cleanFileName("use-settings.js")).toBe("use-settings.js");
    expect(cleanFileName("facade.js")).toBe("facade.js");
    expect(cleanFileName("decade.min.js")).toBe("decade.min.js");
    expect(cleanFileName("lib-decade.js")).toBe("lib-decade.js");
    expect(cleanFileName("vendor.cafebabe.js")).toBe("vendor.cafebabe.js");
    expect(cleanFileName("index.settings.js")).toBe("index.settings.js");
    expect(cleanFileName("index-BxK3a9Qz.js")).toBe("index.js");
    expect(cleanFileName("app.3f2a91c.js")).toBe("app.js");
  });

  it("strips Vite hashes with no digit when they mix upper and lower case", () => {
    expect(cleanFileName("index-BxKaQzPw.js")).toBe("index.js");
    expect(cleanFileName("chunk-aBcDeFgH.mjs")).toBe("chunk.mjs");
    expect(cleanFileName("use-settings.js")).toBe("use-settings.js");
    expect(cleanFileName("use-SETTINGS.js")).toBe("use-SETTINGS.js");
    expect(cleanFileName("my_component.js")).toBe("my_component.js");
  });
});

describe("normalizeMessage", () => {
  it("replaces UUIDs, long hex runs and numbers", () => {
    expect(normalizeMessage("User 42 not found (id 3f2a91c0-1b2c-4d5e-8f90-a1b2c3d4e5f6)")).toBe("User <n> not found (id <uuid>)");
    expect(normalizeMessage("token deadbeefcafe1234 expired after 1.5s")).toBe("token <hex> expired after <n>s");
    expect(normalizeMessage("short abc123 stays")).toBe("short abc<n> stays");
  });
});

describe("fingerprintOf", () => {
  const base = { level: "error", type: "TypeError", message: "x is undefined", stack: V8_STACK };

  it("is a 16-char hex string", () => {
    expect(fingerprintOf(base)).toMatch(/^[0-9a-f]{16}$/);
  });

  it("stays the same when lines, columns or build hashes change", () => {
    const rebuilt = V8_STACK.replace("app.3f2a91c.js", "app.9e8d7c6.js").replace("user-BxQ3k9aZ.js", "user-Zz9_yX1a.js");

    expect(fingerprintOf({ ...base, stack: withPositions(V8_STACK, 7) })).toBe(fingerprintOf(base));
    expect(fingerprintOf({ ...base, stack: rebuilt })).toBe(fingerprintOf(base));
  });

  it("stays the same when Astro dot-separated hashes change", () => {
    const first = {
      ...base,
      stack: "TypeError: x is undefined\n    at renderChart (https://app.test/assets/dividend-setting.zgMZs48Q.js:10:5)",
    };
    const rebuilt = {
      ...first,
      stack: first.stack.replace("zgMZs48Q", "C2sunxAC"),
    };

    expect(fingerprintOf(rebuilt)).toBe(fingerprintOf(first));
  });

  it("ignores the message when there are frames", () => {
    expect(fingerprintOf({ ...base, message: "y is undefined" })).toBe(fingerprintOf(base));
  });

  it("differs by level, type and top frames", () => {
    expect(fingerprintOf({ ...base, type: "RangeError" })).not.toBe(fingerprintOf(base));
    expect(fingerprintOf({ ...base, level: "warning" })).not.toBe(fingerprintOf(base));
    expect(fingerprintOf({ ...base, stack: V8_STACK.replace("at render", "at paint") })).not.toBe(fingerprintOf(base));
  });

  it("uses only the top 5 frames", () => {
    expect(fingerprintOf({ ...base, stack: V8_STACK.replace("at main", "at other") })).toBe(fingerprintOf(base));
  });

  it("falls back to level and the normalized message without frames", () => {
    const a = fingerprintOf({ level: "error", type: "Error", message: "Order 1001 failed", stack: "" });
    const b = fingerprintOf({ level: "error", type: "Error", message: "Order 2002 failed", stack: undefined });
    const c = fingerprintOf({ level: "warning", type: "Error", message: "Order 1001 failed", stack: "" });

    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("uses an explicit fingerprint when given", () => {
    const a = fingerprintOf({ ...base, fingerprint: "checkout-timeout" });
    const b = fingerprintOf({ level: "info", type: "X", message: "other", stack: "", fingerprint: "checkout-timeout" });
    const c = fingerprintOf({ ...base, fingerprint: ["checkout", "timeout"] });

    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(c).not.toBe(fingerprintOf(base));
  });
});
