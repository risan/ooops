export function publishableAsset(asset) {
  return typeof asset === "string" && asset.length <= 1024 && /^\/(?!\/)[^#\s]+$/.test(asset);
}

export function checkMapAsset(trace, asset) {
  if (trace.file !== undefined && trace.file !== null) {
    if (
      typeof trace.file !== "string" ||
      trace.file.split("/").pop() !== decodeURIComponent(asset.split("?")[0].split("/").pop())
    ) {
      throw new Error(
        "Map file does not match the selected asset. Choose its exact generated asset path.",
      );
    }
  }
}

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const digits = new Int8Array(128).fill(-1);

for (let i = 0; i < alphabet.length; i++) {
  digits[alphabet.charCodeAt(i)] = i;
}

export function validateMap(map, { upload = false } = {}) {
  if (
    !map ||
    map.version !== 3 ||
    !Array.isArray(map.sources) ||
    !Array.isArray(map.names) ||
    typeof map.mappings !== "string" ||
    map.sections !== undefined ||
    !map.sources.every((source) => typeof source === "string") ||
    !map.names.every((name) => typeof name === "string") ||
    (map.sourceRoot !== undefined && typeof map.sourceRoot !== "string")
  ) {
    throw new Error("Unsupported source map. Choose a standard version 3 .map file.");
  }

  const { mappings } = map;

  // Bound Worker CPU. The publisher and both readers always check every delta.
  if (upload && mappings.length > 200_000) {
    if (/[^A-Za-z0-9+/,;]/.test(mappings) || /[g-z0-9+/](?:[,;]|$)/.test(mappings)) {
      throw new Error("Invalid source map encoding.");
    }

    return;
  }

  const positions = [0, 0, 0, 0, 0];
  let field = 0;
  let shift = 0;
  let value = 0;
  let segments = 0;
  let separators = 0;

  for (let i = 0; i <= mappings.length; i++) {
    const code = mappings.charCodeAt(i);

    if (i === mappings.length || code === 44 || code === 59) {
      const emptyLine = field === 0 && code !== 44 && mappings[i - 1] !== ",";

      if (shift !== 0 || (!emptyLine && field !== 1 && field !== 4 && field !== 5)) {
        throw new Error("Invalid source map segment.");
      }

      if (!emptyLine) {
        segments++;
      }

      if (i < mappings.length) {
        separators++;
      }

      if (segments > 500000 || separators > 500000) {
        throw new Error("Source map has too many lines or segments.");
      }

      // Only the generated column resets on a new generated line.
      if (code === 59) {
        positions[0] = 0;
      }

      field = 0;
      continue;
    }

    const digit = digits[code];

    if (
      digit === undefined ||
      digit < 0 ||
      field >= 5 ||
      shift > 30 ||
      (shift === 30 && digit > 3)
    ) {
      throw new Error("Invalid source map encoding.");
    }

    value |= (digit & 31) << shift;

    if (digit & 32) {
      shift += 5;
      continue;
    }

    const delta = value & 1 ? -(value >>> 1) : value >>> 1;
    const next = positions[field] + delta;

    if (
      value === 1 ||
      next < 0 ||
      next > 0x7fffffff ||
      (field === 1 && next >= map.sources.length) ||
      (field === 4 && next >= map.names.length)
    ) {
      throw new Error("Invalid source map position.");
    }

    positions[field++] = next;
    shift = 0;
    value = 0;
  }
}
