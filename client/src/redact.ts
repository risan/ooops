import { normalizeMessage } from "./fingerprint.js";

// Longer than any message that is sent, and short enough for these expressions.
const MAX_SCAN = 5000;
// A link in any scheme, also `data:` and `blob:`.
const LINK = /\b(?:[a-z][a-z\d+.-]*:\/\/|data:|blob:)[^\s"'`)]+/gi;
const EMAIL = /[^\s"'`<>@/]+(?:@|%40)[^\s"'`<>@/]+/gi;

// The `@` of a Firefox or Safari frame stands before the address, not inside a path.
const EMAIL_IN_PATH = /\/[^\s/@]+(?:@|%40)[^\s/@:)]+/gi;

// A message without what a visitor can put into it: quoted text, links, email
// addresses and numbers. The names that engines quote after "reading" and similar
// words come from the code, so they stay.
export function redactText(message: string): string {
  const text = message
    .slice(0, MAX_SCAN)
    // V8 quotes the start of the JSON text, which has quotes of its own.
    .replace(/(^|, )[^,]*?"[^]*" ?(?:\.\.\. ?)?is not valid JSON/, "$1<text> is not valid JSON")
    .replace(LINK, "<url>")
    .replace(EMAIL, "<email>")
    .replace(/“[^”]*(?:”|$)|‘[^’]*(?:’|$)|«[^»]*(?:»|$)/g, "<text>")
    .replace(/(reading |setting |property |evaluating |^|\W)(["'`])(?:\\.|(?!\2)[^\\])*\2/g, (match, before: string) =>
      before.length > 1 ? match : `${before}<text>`)
    // A quote that never closes, for example because the message was cut.
    .replace(/(^|\W)(["'`])(?:(?!\2)[^])*$/, "$1<text>");

  return normalizeMessage(text);
}

// Only lines with a position in a file, without the query and fragment of its address.
export function redactFrames(lines: string[]): string[] {
  return lines
    .filter((line) => /(?::\d+|<anonymous>|\[native code\]|\(native\))\)?\s*$/.test(line))
    .map((line) => line.replace(/(\w:\/\/[^?#]*)[?#].*?((?::\d+){0,2}\)?)\s*$/, "$1$2").replace(EMAIL_IN_PATH, "/<email>"));
}

export function redactPath(path: string): string {
  return path.replace(EMAIL_IN_PATH, "/<email>");
}
