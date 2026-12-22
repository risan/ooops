import { TraceMap, originalPositionFor } from "@jridgewell/trace-mapping";

import { checkMapAsset, publishableAsset, validateMap } from "./map-validation.js";

export { checkMapAsset, publishableAsset };

export const MAX_MAP_BYTES = 10 * 1024 * 1024;
// Limits for stored maps, in the dashboard and in MCP: a small map can expand
// to a huge trace through its source root or a long symbol name.
export const SOURCE_BUDGET = 256 * 1024;
const MAX_TRACE_LENGTH = 65536;

export function assetPath(value) {
  try {
    const url = new URL(value, "https://local.invalid");

    if (!["https:", "http:"].includes(url.protocol)) {
      return null;
    }

    return url.pathname + url.search;
  } catch {
    return null;
  }
}

export function stackFrames(stack) {
  return String(stack)
    .split("\n")
    .map((text) => {
      // V8/Chromium and Firefox/WebKit put the location at the end of a frame.
      const match = text.match(
        /^(?:\s*at\s+(?:[^()]*\(|async\s+)?|(?!\s*(?:at\s|\/))[^@:\n]*@|\s*)((?:https?:\/\/[^/\s()]+\/|\/(?!\/))[^\s()]*):(\d+):(\d+)\)?\s*$/,
      );

      if (!match) {
        return { text };
      }

      const line = Number(match[2]);
      const column = Number(match[3]);

      if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column) || line < 1 || column < 1) {
        return { text };
      }

      return {
        text,
        asset: assetPath(match[1]),
        line,
        column,
        location: match[1] + ":" + match[2] + ":" + match[3],
      };
    });
}

export function parseMap(text, sourceBudget) {
  if (typeof text !== "string" || new TextEncoder().encode(text).length > MAX_MAP_BYTES) {
    throw new Error("Choose a source map smaller than 10 MiB.");
  }

  const map = JSON.parse(text);

  validateMap(map);

  if (
    map.sourcesContent !== undefined &&
    (!Array.isArray(map.sourcesContent) ||
      !map.sourcesContent.every((source) => source === null || typeof source === "string"))
  ) {
    throw new Error("Invalid source content in map.");
  }

  // TraceMap resolves the root for every source before looking up even one frame.
  if (sourceBudget) {
    const cost = map.sources.length * (64 + (map.sourceRoot?.length ?? 0));

    if (cost > sourceBudget.remaining) {
      throw new Error("Source map exceeds the source path budget.");
    }

    sourceBudget.remaining -= cost;
  }

  return new TraceMap(map);
}

export function mappedFrame(frame, trace) {
  if (!frame.asset) {
    return frame.text;
  }

  try {
    // Browser stacks use one-based columns; source maps use zero-based columns.
    const original = originalPositionFor(trace, { line: frame.line, column: frame.column - 1 });

    if (original.source === null || original.line === null || original.column === null) {
      return frame.text;
    }

    const name = original.name ? ` [${original.name}]` : "";

    return (
      frame.text.replace(
        frame.location,
        () => `${original.source}:${original.line}:${original.column + 1}`,
      ) + name
    );
  } catch {
    return frame.text;
  }
}

// Stack paths are untrusted. Send only a bounded set of exact keys to the
// authenticated admin API, never requests to the locations in the stack.
export async function publishedMaps(projectId, release, frames, lookup) {
  const maps = new Map();
  let failed = false;

  if (!projectId || !release) {
    return { maps, failed };
  }

  const assets = [...new Set(frames.map((frame) => frame.asset).filter(publishableAsset))];
  const sourceBudget = { remaining: SOURCE_BUDGET };
  let size = 0;

  for (const asset of assets.slice(0, 6)) {
    try {
      const { map } = await lookup({ project_id: projectId, release, asset });

      if (map) {
        size += map.length;

        if (size > 4_500_000) {
          failed = true;
          break;
        }

        const trace = parseMap(map, sourceBudget);
        checkMapAsset(trace, asset);
        maps.set(asset, trace);
      }
    } catch {
      failed = true;
    }
  }

  return { maps, failed };
}

// The trace with every frame mapped that has a map under its `key`, or null
// when it gets longer than `limit`. Checked per frame, so it never builds the
// whole trace.
export function renderTrace(frames, maps, { key = "asset", limit = MAX_TRACE_LENGTH } = {}) {
  let text = "";

  for (const [index, frame] of frames.entries()) {
    const trace = maps.get(frame[key]);
    text += (index ? "\n" : "") + (trace ? mappedFrame(frame, trace) : frame.text);

    if (text.length > limit) {
      return null;
    }
  }

  return text;
}
