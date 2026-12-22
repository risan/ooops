import { checkMapAsset, mappedFrame, parseMap, publishableAsset, stackFrames } from "../dashboard/trace.js";

export const MAP_BUDGET = 128 * 1024;

function safeSample({ ts, release, environment, data, context, breadcrumbs }) {
  const stack = typeof data?.stack === "string" ? data.stack : null;
  const result = { ts, release, environment, stack, context, breadcrumbs };

  if (typeof data?.url === "string") {
    try {
      const url = new URL(data.url);

      if (["https:", "http:"].includes(url.protocol)) {
        result.url = url.origin + url.pathname;
      }
    } catch {
      // Drop malformed URLs and never forward credentials or query strings.
    }
  }

  return result;
}

export async function sampleDetails(projectId, samples, lookup) {
  const details = samples.map(safeSample);
  const keys = new Map();
  const traces = new Map();

  for (const sample of details) {
    if (!sample.stack || !sample.release || !projectId) {
      continue;
    }

    sample.mapped_stack = null;
    sample.map_lookup_failed = false;

    // Avoid backtracking on long, malformed lines supplied by ingest clients.
    if (sample.stack.split("\n").some(line => line.length > 1024 || /\s{64}/.test(line))) {
      sample.map_lookup_failed = true;
      continue;
    }

    const frames = stackFrames(sample.stack);
    traces.set(sample, frames);

    for (const frame of frames) {
      if (publishableAsset(frame.asset)) {
        frame.key = JSON.stringify([sample.release, frame.asset]);

        if (keys.size < 6) {
          keys.set(frame.key, { release: sample.release, asset: frame.asset });
        }
      }
    }
  }

  if (!keys.size) {
    return details;
  }

  // One lookup batch and one decode per release and asset across all retained samples.
  let remaining = MAP_BUDGET;
  const sourceBudget = { remaining: 256 * 1024 };
  const maps = new Map();
  const rows = await lookup(projectId, [...keys.values()]).catch(() => []);
  let i = 0;

  for (const [key, { asset }] of keys) {
    const row = rows[i++];

    if (row === null) {
      maps.set(key, null);
      continue;
    }

    if (!row?.payload || row.bytes > remaining) {
      continue;
    }

    remaining -= row.bytes;
    try {
      const trace = parseMap(row.payload, sourceBudget);
      checkMapAsset(trace, asset);
      maps.set(key, trace);
    } catch {
      // Unavailable entries keep their original locations.
    }
  }

  for (const [sample, frames] of traces) {
    sample.map_lookup_failed = frames.some(frame => frame.key && !maps.has(frame.key));
    let mapped = "";

    for (const frame of frames) {
      const trace = maps.get(frame.key);
      mapped += (trace ? mappedFrame(frame, trace) : frame.text) + "\n";

      if (mapped.length > 65536) {
        sample.map_lookup_failed = true;
        mapped = "";
        break;
      }
    }

    if (mapped && mapped.slice(0, -1) !== sample.stack) {
      sample.mapped_stack = mapped.slice(0, -1);
    }
  }

  return details;
}
