const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = 0xffffffffffffffffn;
const TOP_FRAMES = 5;
// Unminified lines rarely get this long.
const MINIFIED_COLUMN = 200;
const MAX_MESSAGE = 1000;
const encoder = new TextEncoder();

export type Frame = { fn: string; file: string; column: number };

export function fnv1a64(text: string): string {
  let hash = FNV_OFFSET;

  for (const byte of encoder.encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * FNV_PRIME) & MASK_64;
  }

  return hash.toString(16).padStart(16, "0");
}

function looksLikeBuildHash(token: string): boolean {
  return /\d/.test(token) || (/[a-z]/.test(token) && /[A-Z]/.test(token));
}

// File name only: no path, query, hash, line or column, and no build hash
// (app.3f2a91c.js, chunk-4f9e2a7b.js, Vite's index-BxQ3k9aZ.js, Astro's
// dividend-setting.zgMZs48Q.js), so a redeploy does not split one issue into many.
export function cleanFileName(location: string): string {
  const withoutPosition = location.replace(/:\d+(?::\d+)?$/, "");
  const withoutQuery = withoutPosition.replace(/[?#].*$/, "");
  const name = withoutQuery.split(/[/\\]/).pop() ?? "";

  // A hex hash must hold a digit, so vendor.cafebabe.js keeps its name. Vite
  // and Astro's 8-character base64url hashes often have no digit, so those
  // count when they hold a digit or mix upper and lower case.
  return name
    .replace(/[.-](?=[0-9a-f]*\d)[0-9a-f]{6,}(?=\.)/g, "")
    .replace(/[.-]([A-Za-z0-9_-]{8})(?=\.[mc]?js$)/, (match, token: string) => (looksLikeBuildHash(token) ? "" : match));
}

function frame(fn: string, location: string): Frame {
  return { fn, file: cleanFileName(location), column: Number(/:\d+:(\d+)$/.exec(location)?.[1] ?? 0) };
}

function v8Frame(rest: string): Frame {
  const open = rest.lastIndexOf(" (");

  if (rest.endsWith(")") && open !== -1) {
    return frame(rest.slice(0, open).replace(/^(?:async|new)\s+/, ""), rest.slice(open + 2, -1));
  }

  return frame("", rest);
}

export function parseStack(stack: string): Frame[] {
  const lines = stack.split("\n");
  const v8Lines = lines.map((line) => /^\s*at\s+(.+)$/.exec(line)).filter((match) => match !== null);

  if (v8Lines.length > 0) {
    return v8Lines.map((match) => v8Frame(match[1]!.trim()));
  }

  const frames: Frame[] = [];

  for (const line of lines) {
    const at = line.indexOf("@");

    if (at === -1) {
      continue;
    }

    frames.push(frame(line.slice(0, at).trim(), line.slice(at + 1).trim()));
  }

  return frames;
}

export function normalizeMessage(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\b[0-9a-f]{8,}\b/gi, "<hex>")
    .replace(/\d+(?:\.\d+)?/g, "<n>");
}

// A minifier gives functions, classes and private methods new names of 1 to 3
// characters in each build, but keeps property names. So `Xe.render` becomes
// `_.render`. Three characters count only far into a line, because names such as
// `run` are common in code that is not minified.
export function stableName({ fn, file, column }: Frame): string {
  // Built-in code: <anonymous>, [native code].
  if (/^[<[]/.test(file)) {
    return fn;
  }

  // No lookbehind here: older Safari versions cannot parse it.
  return fn.replace(/(\.|\[as )?(#?)([A-Za-z_$][\w$]*)/g, (match, prefix = "", hash: string, name: string) => {
    const keepsName = prefix !== "" && hash === "";
    const longest = !keepsName && column > MINIFIED_COLUMN ? 3 : 2;

    return name.length <= longest ? `${prefix}_` : match;
  });
}

// The message without the parts that differ between builds (minified variable
// names) or between users (quoted values, addresses, numbers). Property names
// stay: they are not minified and they tell errors apart.
export function messageShape(message: string): string {
  const text = message
    .slice(0, MAX_MESSAGE)
    .replace(/\bhttps?:\/\/[^\s"'`)]+/gi, "<url>")
    .replace(/[^\s"'`<>@]+@[^\s"'`<>@]+/g, "<email>")
    .replace(/(reading |property |evaluating |^|\W)(["'`])[^"'`]*\2/g, (match, before: string) => (before.length > 1 ? match : `${before}<text>`))
    .replace(/(\.|reading '|property ["'])?([\w$]+)/g, (match, property, name: string) =>
      property || name.length > 3 || /^\d/.test(name) ? match : "_");

  return normalizeMessage(text);
}

export type FingerprintInput = {
  level: string;
  type: string;
  message: string;
  stack?: string;
  fingerprint?: string | string[];
};

export function fingerprintOf(input: FingerprintInput): string {
  if (input.fingerprint !== undefined) {
    const parts = Array.isArray(input.fingerprint) ? input.fingerprint : [input.fingerprint];

    return fnv1a64(`custom\n${parts.map(String).join("\n")}`);
  }

  const frames = parseStack(input.stack ?? "").slice(0, TOP_FRAMES);

  if (frames.length > 0) {
    // A class name used as the error type is minified too.
    const type = input.type.length <= 3 ? "_" : input.type;
    const names = frames.map(stableName);
    const lines = frames.map((frame, index) => `${names[index]} ${frame.file}`);

    // Without these names, unrelated errors in one bundle look the same, so
    // the message has to tell them apart.
    if (type !== input.type || names.some((name, index) => name !== frames[index]!.fn)) {
      lines.push(messageShape(input.message));
    }

    return fnv1a64(`${input.level}\n${type}\n${lines.join("\n")}`);
  }

  return fnv1a64(`${input.level}\n${normalizeMessage(input.message)}`);
}
