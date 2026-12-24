// What browsers report on a page although nothing in the app is wrong, or
// without any detail that could help to find it.
const EMPTY = /^(?:Uncaught )?Script error\.?$/;
const HARMLESS = /^(?:Uncaught )?(?:Error: )?ResizeObserver loop /;
// Safari hides the addresses of extensions behind webkit-masked-url.
const EXTENSION = /^(?:[\w-]+-)?extension$|^webkit-masked-url$/;

/**
 * For `ignore`: a file of the app that could not be loaded. That happens in a tab from before a
 * deploy, but also when a deploy is broken, so the client does not ignore it by itself.
 */
export const STALE_FILES =
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS|Loading (?:CSS )?chunk \S+ failed/i;

function schemes(stack: string): string[] {
  const found: string[] = [];

  for (const line of stack.split("\n")) {
    const scheme = /^\s*at .*?([\w-]+):\/\//.exec(line) ?? /@([\w-]+):\/\//.exec(line);

    if (scheme) {
      found.push(scheme[1]!);
    }
  }

  return found;
}

/** Only for errors that nobody handled: what an app reports itself always counts. */
export function isNoise(message: string, stack: string, file = ""): boolean {
  if (EMPTY.test(message) || HARMLESS.test(message)) {
    return true;
  }

  // An extension can wrap a function of the page, so one frame of the page is enough to keep it.
  const from = schemes(stack);

  if (from.length > 0) {
    return from.every((scheme) => EXTENSION.test(scheme));
  }

  return EXTENSION.test(/^([\w-]+):\/\//.exec(file)?.[1] ?? "");
}

export function matchesAny(patterns: (string | RegExp)[], text: string): boolean {
  // search() starts at the beginning, also for an expression with the flag g.
  return patterns.some((pattern) => (typeof pattern === "string" ? pattern !== "" && text.includes(pattern) : text.search(pattern) !== -1));
}
