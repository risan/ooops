import { api } from "./api.js";
import {
  MAX_MAP_BYTES,
  checkMapAsset,
  parseMap,
  publishedMaps,
  renderTrace,
  stackFrames,
} from "./trace.js";
export * from "./trace.js";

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
  let published = new Map();
  const panel = element("details", "", "source-maps");
  const summary = element("summary", "Private source maps");
  panel.append(summary);
  panel.append(
    element(
      "p",
      "Published mappings load automatically. Import a local .map to override them in this browser. Local files stay on this device.",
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
  // Apart from the status, because it belongs to what is rendered now and not
  // to the last action.
  const lengthNote = element("p", "", "source-map-status");
  lengthNote.setAttribute("role", "status");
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
    // The owner's own files have no limit. Published maps come from builds.
    const usesPublished = frames.some(({ asset }) => published.has(asset) && !traces.has(asset));
    const rendered = renderTrace(
      frames,
      new Map([...published, ...traces]),
      usesPublished ? {} : { limit: Infinity },
    );
    lengthNote.textContent =
      rendered === null ? "The mapped trace is too long to show. This is the original trace." : "";
    const mapped = rendered ?? stack;
    summary.textContent =
      mapped === stack
        ? "Private source maps"
        : rawMode
          ? "Private source maps · Raw trace"
          : "Private source maps · Mapped trace";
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
  panel.append(select, input, element("div", "", "source-map-controls"), lengthNote, status);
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
    let signal;
    const lookup = publishedMaps(projectId, release, frames, (body) => {
      signal ??= AbortSignal.timeout(5000);

      return api("POST", "/api/admin/source-maps", body, { optional: true, signal });
    });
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

    setBusy(false);
    const remote = await lookup;
    published = remote.maps;
    refresh();

    if (status.textContent) {
      return;
    }

    status.textContent =
      failed || remote.failed
        ? "Some maps were unavailable. Unmapped frames keep their original locations."
        : traces.size || published.size
          ? `${published.size} published and ${traces.size} local map(s) loaded. Unmapped frames keep their raw locations.`
          : "Choose the exact generated asset, then import its .map file.";
  }

  load().catch(() => {
    setBusy(false);
    status.textContent = "Automatic mapping unavailable. You can still import a local map.";
  });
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
