import { TraceMap, decodedMappings, originalPositionFor } from "@jridgewell/trace-mapping";

export const MAX_MAP_BYTES = 10 * 1024 * 1024;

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
      const match = text.match(/((?:https?:\/\/|\/)[^\s()]+):(\d+):(\d+)\)?\s*$/);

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
        location: match[0].replace(/\)\s*$/, ""),
      };
    });
}

export function parseMap(text) {
  if (typeof text !== "string" || new TextEncoder().encode(text).length > MAX_MAP_BYTES) {
    throw new Error("Choose a source map smaller than 10 MiB.");
  }

  const map = JSON.parse(text);

  if (
    !map ||
    map.version !== 3 ||
    !Array.isArray(map.sources) ||
    !Array.isArray(map.names) ||
    typeof map.mappings !== "string" ||
    map.sections ||
    !map.sources.every((source) => typeof source === "string") ||
    !map.names.every((name) => typeof name === "string") ||
    (map.sourceRoot !== undefined && typeof map.sourceRoot !== "string") ||
    !/^[A-Za-z0-9+/,;]*$/.test(map.mappings)
  ) {
    throw new Error("Unsupported source map. Choose a standard version 3 .map file.");
  }

  if (
    map.sourcesContent !== undefined &&
    (!Array.isArray(map.sourcesContent) ||
      !map.sourcesContent.every((source) => source === null || typeof source === "string"))
  ) {
    throw new Error("Invalid source content in map.");
  }

  let separators = 0;

  for (const character of map.mappings) {
    if (character === ";" || character === ",") {
      separators += 1;

      if (separators > 500000) {
        throw new Error("Source map has too many lines or segments.");
      }
    }
  }

  // Reject truncated VLQ fields instead of letting a permissive decoder fill zeros.
  for (const line of map.mappings.split(";")) {
    if (!line) {
      continue;
    }

    for (const segment of line.split(",")) {
      let fields = 0;
      let continued = false;

      for (const character of segment) {
        const digit = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(
          character,
        );
        continued = digit >= 32;

        if (!continued) {
          fields += 1;
        }
      }

      if (continued || ![1, 4, 5].includes(fields)) {
        throw new Error("Invalid source map mappings.");
      }
    }
  }

  const trace = new TraceMap(map);
  let segments = 0;

  for (const line of decodedMappings(trace)) {
    let previous = -1;

    for (const segment of line) {
      segments += 1;

      if (
        segments > 500000 ||
        ![1, 4, 5].includes(segment.length) ||
        !segment.every((value) => Number.isSafeInteger(value) && value >= 0) ||
        segment[0] < previous ||
        (segment.length > 1 && segment[1] >= map.sources.length) ||
        (segment.length === 5 && segment[4] >= map.names.length)
      ) {
        throw new Error("Invalid or overly complex source map.");
      }

      previous = segment[0];
    }
  }

  return trace;
}

export function checkMapAsset(trace, asset) {
  if (trace.file !== undefined && trace.file !== null) {
    if (
      typeof trace.file !== "string" ||
      trace.file.split("/").pop() !== asset.split("?")[0].split("/").pop()
    ) {
      throw new Error(
        "Map file does not match the selected asset. Choose its exact generated asset path.",
      );
    }
  }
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

export function openStore(indexedDB = globalThis.indexedDB) {
  return new Promise((resolve, reject) => {
    if (!indexedDB) {
      reject(new Error("Local storage unavailable in this browser."));

      return;
    }

    const request = indexedDB.open("snag-private-source-maps", 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("maps", { keyPath: ["project", "release", "asset"] });
    };
    request.onerror = () => reject(new Error("Could not open local source map storage."));
    request.onblocked = () => reject(new Error("Close other Snag tabs and retry local storage."));
    request.onsuccess = () => resolve(request.result);
  });
}

export async function mapRecord(action, project, release, asset, text, indexedDB) {
  if (!project || typeof release !== "string" || !release || !asset) {
    throw new Error("A project, exact sample release and asset path are required.");
  }

  const db = await openStore(indexedDB);

  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction("maps", action === "get" ? "readonly" : "readwrite");
      const store = transaction.objectStore("maps");
      const key = [String(project), release, asset];
      const request =
        action === "get"
          ? store.get(key)
          : action === "delete"
            ? store.delete(key)
            : store.put({ project: String(project), release, asset, text });
      transaction.oncomplete = () => resolve(request.result?.text || null);
      transaction.onerror = () =>
        reject(
          new Error(
            "Could not save or read local source maps. Browser storage may be full or unavailable.",
          ),
        );
      transaction.onabort = transaction.onerror;
    });
  } finally {
    db.close();
  }
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text || "";

  if (className) {
    node.className = className;
  }

  return node;
}

export function attach({ projectId, release, stack, container, onChange }) {
  const frames = stackFrames(stack);
  const assets = [...new Set(frames.map((frame) => frame.asset).filter(Boolean))];
  const traces = new Map();
  const panel = element("details", "", "source-maps");
  panel.append(element("summary", "Private source maps"));
  panel.append(
    element(
      "p",
      "Import hidden .map files from your build to read original frames. Maps stay in this browser; nothing is uploaded or fetched.",
      "sub",
    ),
  );
  panel.append(
    element(
      "p",
      `Sample release: ${release || "not provided"}. Storage is separate for each project, release and exact asset path.`,
      "sub",
    ),
  );
  const status = element("p", "", "source-map-status");
  status.setAttribute("role", "status");
  const select = element("select");
  select.setAttribute("aria-label", "Generated asset path for this source map");

  for (const asset of assets) {
    const option = element("option", asset);
    option.value = asset;
    select.append(option);
  }

  const input = element("input");
  input.type = "file";
  input.accept = ".map,application/json";
  input.setAttribute("aria-label", "Choose local source map");
  const raw = element("button", "Show raw trace");
  raw.type = "button";
  raw.disabled = true;
  raw.setAttribute("aria-pressed", "false");
  let rawMode = false;
  let busy = false;

  function refresh() {
    const mapped = frames
      .map((frame) =>
        traces.has(frame.asset) ? mappedFrame(frame, traces.get(frame.asset)) : frame.text,
      )
      .join("\n");
    raw.disabled = mapped === stack;
    raw.textContent = rawMode ? "Show mapped trace" : "Show raw trace";
    raw.setAttribute("aria-pressed", String(rawMode));
    onChange(rawMode ? stack : mapped);
    forget.disabled = busy || !traces.has(select.value);
    forgetRelease.disabled = busy;
  }

  function setBusy(value) {
    busy = value;
    input.disabled = value;
    select.disabled = value;
    refresh();
  }

  const forget = element("button", "Forget selected map");
  forget.type = "button";
  const forgetRelease = element("button", "Forget maps for this release");
  forgetRelease.type = "button";
  forget.addEventListener("click", async () => {
    setBusy(true);

    try {
      await mapRecord("delete", projectId, release, select.value);
      traces.delete(select.value);
      status.textContent = "Local map forgotten.";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      setBusy(false);
    }
  });
  forgetRelease.addEventListener("click", async () => {
    setBusy(true);

    try {
      await forgetScope(projectId, release);
      traces.clear();
      status.textContent = "All local maps for this project and release forgotten.";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      setBusy(false);
    }
  });
  raw.addEventListener("click", () => {
    rawMode = !rawMode;
    refresh();
  });
  select.addEventListener("change", refresh);
  input.addEventListener("change", async () => {
    const file = input.files[0];
    const asset = select.value;

    if (!file) {
      return;
    }

    setBusy(true);

    try {
      if (file.size > MAX_MAP_BYTES) {
        throw new Error("Choose a source map smaller than 10 MiB.");
      }

      const text = await file.text();
      const trace = parseMap(text);
      checkMapAsset(trace, asset);
      await mapRecord("put", projectId, release, asset, text);
      traces.set(asset, trace);
      rawMode = false;
      status.textContent = `Saved locally for ${asset}.`;
    } catch (error) {
      status.textContent = `Map not imported. ${error.message}`;
    } finally {
      input.value = "";
      setBusy(false);
    }
  });
  panel.append(select, input, element("div", "", "source-map-controls"), status);
  panel.querySelector(".source-map-controls").append(raw, forget, forgetRelease);
  container.append(panel);

  if (!release || !assets.length || !projectId) {
    input.disabled = true;
    select.disabled = true;
    forget.disabled = true;
    forgetRelease.disabled = true;
    status.textContent = !release
      ? "Send a release with the event before importing maps. Unversioned samples cannot be matched safely."
      : "No supported generated stack locations in this sample.";

    return;
  }

  setBusy(true);
  async function load() {
    let failed = false;

    for (const asset of assets) {
      try {
        const text = await mapRecord("get", projectId, release, asset);

        if (text) {
          const trace = parseMap(text);
          checkMapAsset(trace, asset);
          traces.set(asset, trace);
        }
      } catch {
        failed = true;
      }
    }

    status.textContent = failed
      ? "Some local maps could not be read. Import again or forget maps for this release."
      : traces.size
        ? `${traces.size} local map(s) loaded. Unmapped frames keep their raw locations.`
        : "Choose the exact generated asset, then import its .map file.";
    setBusy(false);
  }

  load();
}

export async function forgetScope(project, release, indexedDB) {
  const db = await openStore(indexedDB);

  try {
    await new Promise((resolve, reject) => {
      const transaction = db.transaction("maps", "readwrite");
      const request = transaction.objectStore("maps").openCursor();
      request.onsuccess = () => {
        const cursor = request.result;

        if (!cursor) {
          return;
        }

        if (cursor.value.project === String(project) && cursor.value.release === release) {
          cursor.delete();
        }

        cursor.continue();
      };
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(new Error("Could not forget local source maps."));
      transaction.onabort = transaction.onerror;
    });
  } finally {
    db.close();
  }
}
