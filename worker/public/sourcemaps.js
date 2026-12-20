"use strict";
var SnagSourceMaps = (() => {
  var __create = Object.create;
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __getProtoOf = Object.getPrototypeOf;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __commonJS = (cb, mod) => function __require() {
    try {
      return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
    } catch (e) {
      throw mod = 0, e;
    }
  };
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, { get: all[name], enumerable: true });
  };
  var __copyProps = (to, from, except, desc) => {
    if (from && typeof from === "object" || typeof from === "function") {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
    }
    return to;
  };
  var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
    // If the importer is in node compatibility mode or this is not an ESM
    // file that has been converted to a CommonJS file using a Babel-
    // compatible transform (i.e. "__esModule" has not been set), then set
    // "default" to the CommonJS "module.exports" for node compatibility.
    isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
    mod
  ));
  var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

  // ../node_modules/@jridgewell/resolve-uri/dist/resolve-uri.umd.js
  var require_resolve_uri_umd = __commonJS({
    "../node_modules/@jridgewell/resolve-uri/dist/resolve-uri.umd.js"(exports, module) {
      (function(global, factory) {
        typeof exports === "object" && typeof module !== "undefined" ? module.exports = factory() : typeof define === "function" && define.amd ? define(factory) : (global = typeof globalThis !== "undefined" ? globalThis : global || self, global.resolveURI = factory());
      })(exports, (function() {
        "use strict";
        const schemeRegex = /^[\w+.-]+:\/\//;
        const urlRegex = /^([\w+.-]+:)\/\/([^@/#?]*@)?(\[[^\]]+\]|[^:/#?]*)(:\d+)?(\/[^#?]*)?(\?[^#]*)?(#.*)?/;
        const fileRegex = /^file:(?:\/\/((?![a-z]:)[^/#?]*)?)?(\/?[^#?]*)(\?[^#]*)?(#.*)?/i;
        function isAbsoluteUrl(input) {
          return schemeRegex.test(input);
        }
        function isSchemeRelativeUrl(input) {
          return input.startsWith("//");
        }
        function isAbsolutePath(input) {
          return input.startsWith("/");
        }
        function isFileUrl(input) {
          return input.startsWith("file:");
        }
        function isRelative(input) {
          return /^[.?#]/.test(input);
        }
        function parseAbsoluteUrl(input) {
          const match = urlRegex.exec(input);
          return makeUrl(match[1], match[2] || "", match[3], match[4] || "", match[5] || "/", match[6] || "", match[7] || "");
        }
        function parseFileUrl(input) {
          const match = fileRegex.exec(input);
          const path = match[2];
          return makeUrl("file:", "", match[1] || "", "", isAbsolutePath(path) ? path : "/" + path, match[3] || "", match[4] || "");
        }
        function makeUrl(scheme, user, host, port, path, query, hash) {
          return {
            scheme,
            user,
            host,
            port,
            path,
            query,
            hash,
            type: 7
          };
        }
        function parseUrl(input) {
          if (isSchemeRelativeUrl(input)) {
            const url2 = parseAbsoluteUrl("http:" + input);
            url2.scheme = "";
            url2.type = 6;
            return url2;
          }
          if (isAbsolutePath(input)) {
            const url2 = parseAbsoluteUrl("http://foo.com" + input);
            url2.scheme = "";
            url2.host = "";
            url2.type = 5;
            return url2;
          }
          if (isFileUrl(input))
            return parseFileUrl(input);
          if (isAbsoluteUrl(input))
            return parseAbsoluteUrl(input);
          const url = parseAbsoluteUrl("http://foo.com/" + input);
          url.scheme = "";
          url.host = "";
          url.type = input ? input.startsWith("?") ? 3 : input.startsWith("#") ? 2 : 4 : 1;
          return url;
        }
        function stripPathFilename(path) {
          if (path.endsWith("/.."))
            return path;
          const index = path.lastIndexOf("/");
          return path.slice(0, index + 1);
        }
        function mergePaths(url, base) {
          normalizePath(base, base.type);
          if (url.path === "/") {
            url.path = base.path;
          } else {
            url.path = stripPathFilename(base.path) + url.path;
          }
        }
        function normalizePath(url, type) {
          const rel = type <= 4;
          const pieces = url.path.split("/");
          let pointer = 1;
          let positive = 0;
          let addTrailingSlash = false;
          for (let i = 1; i < pieces.length; i++) {
            const piece = pieces[i];
            if (!piece) {
              addTrailingSlash = true;
              continue;
            }
            addTrailingSlash = false;
            if (piece === ".")
              continue;
            if (piece === "..") {
              if (positive) {
                addTrailingSlash = true;
                positive--;
                pointer--;
              } else if (rel) {
                pieces[pointer++] = piece;
              }
              continue;
            }
            pieces[pointer++] = piece;
            positive++;
          }
          let path = "";
          for (let i = 1; i < pointer; i++) {
            path += "/" + pieces[i];
          }
          if (!path || addTrailingSlash && !path.endsWith("/..")) {
            path += "/";
          }
          url.path = path;
        }
        function resolve(input, base) {
          if (!input && !base)
            return "";
          const url = parseUrl(input);
          let inputType = url.type;
          if (base && inputType !== 7) {
            const baseUrl = parseUrl(base);
            const baseType = baseUrl.type;
            switch (inputType) {
              case 1:
                url.hash = baseUrl.hash;
              // fall through
              case 2:
                url.query = baseUrl.query;
              // fall through
              case 3:
              case 4:
                mergePaths(url, baseUrl);
              // fall through
              case 5:
                url.user = baseUrl.user;
                url.host = baseUrl.host;
                url.port = baseUrl.port;
              // fall through
              case 6:
                url.scheme = baseUrl.scheme;
            }
            if (baseType > inputType)
              inputType = baseType;
          }
          normalizePath(url, inputType);
          const queryHash = url.query + url.hash;
          switch (inputType) {
            // This is impossible, because of the empty checks at the start of the function.
            // case UrlType.Empty:
            case 2:
            case 3:
              return queryHash;
            case 4: {
              const path = url.path.slice(1);
              if (!path)
                return queryHash || ".";
              if (isRelative(base || input) && !isRelative(path)) {
                return "./" + path + queryHash;
              }
              return path + queryHash;
            }
            case 5:
              return url.path + queryHash;
            default:
              return url.scheme + "//" + url.user + url.host + url.port + url.path + queryHash;
          }
        }
        return resolve;
      }));
    }
  });

  // dashboard/sourcemaps.js
  var sourcemaps_exports = {};
  __export(sourcemaps_exports, {
    MAX_MAP_BYTES: () => MAX_MAP_BYTES,
    assetPath: () => assetPath,
    attach: () => attach,
    checkMapAsset: () => checkMapAsset,
    forgetScope: () => forgetScope,
    mapRecord: () => mapRecord,
    mappedFrame: () => mappedFrame,
    openStore: () => openStore,
    parseMap: () => parseMap,
    stackFrames: () => stackFrames
  });

  // ../node_modules/@jridgewell/sourcemap-codec/dist/sourcemap-codec.mjs
  var comma = ",".charCodeAt(0);
  var semicolon = ";".charCodeAt(0);
  var chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  var intToChar = new Uint8Array(64);
  var charToInt = new Uint8Array(128);
  for (let i = 0; i < chars.length; i++) {
    const c = chars.charCodeAt(i);
    intToChar[i] = c;
    charToInt[c] = i;
  }
  function decodeInteger(reader) {
    let value = 0;
    let shift = 0;
    let integer = 0;
    do {
      const c = reader.next();
      integer = charToInt[c];
      value |= (integer & 31) << shift;
      shift += 5;
    } while (integer & 32);
    return value;
  }
  function decodeSign(num) {
    return num & 1 ? -2147483648 | -(num >>> 1) : num >>> 1;
  }
  function hasMoreVlq(reader, max) {
    if (reader.pos >= max) return false;
    return reader.peek() !== comma;
  }
  var bufLength = 1024 * 16;
  var StringReader = class {
    constructor(buffer) {
      this.pos = 0;
      this.buffer = buffer;
    }
    next() {
      return this.buffer.charCodeAt(this.pos++);
    }
    peek() {
      return this.buffer.charCodeAt(this.pos);
    }
    indexOf(char) {
      const { buffer, pos } = this;
      const idx = buffer.indexOf(char, pos);
      return idx === -1 ? buffer.length : idx;
    }
  };
  function decode(mappings) {
    const { length } = mappings;
    const reader = new StringReader(mappings);
    const decoded = [];
    let genColumn = 0;
    let sourcesIndex = 0;
    let sourceLine = 0;
    let sourceColumn = 0;
    let namesIndex = 0;
    do {
      const semi = reader.indexOf(";");
      const line = [];
      let sorted = true;
      let lastCol = 0;
      genColumn = 0;
      while (reader.pos < semi) {
        let seg;
        genColumn += decodeSign(decodeInteger(reader));
        if (genColumn < lastCol) sorted = false;
        lastCol = genColumn;
        if (hasMoreVlq(reader, semi)) {
          sourcesIndex += decodeSign(decodeInteger(reader));
          sourceLine += decodeSign(decodeInteger(reader));
          sourceColumn += decodeSign(decodeInteger(reader));
          if (hasMoreVlq(reader, semi)) {
            namesIndex += decodeSign(decodeInteger(reader));
            seg = [genColumn, sourcesIndex, sourceLine, sourceColumn, namesIndex];
          } else {
            seg = [genColumn, sourcesIndex, sourceLine, sourceColumn];
          }
        } else {
          seg = [genColumn];
        }
        line.push(seg);
        reader.pos++;
      }
      if (!sorted) sort(line);
      decoded.push(line);
      reader.pos = semi + 1;
    } while (reader.pos <= length);
    return decoded;
  }
  function sort(line) {
    line.sort(sortComparator);
  }
  function sortComparator(a, b) {
    return a[0] - b[0];
  }

  // node_modules/@jridgewell/trace-mapping/dist/trace-mapping.mjs
  var import_resolve_uri = __toESM(require_resolve_uri_umd(), 1);
  function stripFilename(path) {
    if (!path) return "";
    const index = path.lastIndexOf("/");
    return path.slice(0, index + 1);
  }
  function resolver(mapUrl, sourceRoot) {
    const from = stripFilename(mapUrl);
    const prefix = sourceRoot ? sourceRoot + "/" : "";
    return (source) => (0, import_resolve_uri.default)(prefix + (source || ""), from);
  }
  var COLUMN = 0;
  var SOURCES_INDEX = 1;
  var SOURCE_LINE = 2;
  var SOURCE_COLUMN = 3;
  var NAMES_INDEX = 4;
  function maybeSort(mappings, owned) {
    const unsortedIndex = nextUnsortedSegmentLine(mappings, 0);
    if (unsortedIndex === mappings.length) return mappings;
    if (!owned) mappings = mappings.slice();
    for (let i = unsortedIndex; i < mappings.length; i = nextUnsortedSegmentLine(mappings, i + 1)) {
      mappings[i] = sortSegments(mappings[i], owned);
    }
    return mappings;
  }
  function nextUnsortedSegmentLine(mappings, start) {
    for (let i = start; i < mappings.length; i++) {
      if (!isSorted(mappings[i])) return i;
    }
    return mappings.length;
  }
  function isSorted(line) {
    for (let j = 1; j < line.length; j++) {
      if (line[j][COLUMN] < line[j - 1][COLUMN]) {
        return false;
      }
    }
    return true;
  }
  function sortSegments(line, owned) {
    if (!owned) line = line.slice();
    return line.sort(sortComparator2);
  }
  function sortComparator2(a, b) {
    return a[COLUMN] - b[COLUMN];
  }
  var found = false;
  function binarySearch(haystack, needle, low, high) {
    while (low <= high) {
      const mid = low + (high - low >> 1);
      const cmp = haystack[mid][COLUMN] - needle;
      if (cmp === 0) {
        found = true;
        return mid;
      }
      if (cmp < 0) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    found = false;
    return low - 1;
  }
  function upperBound(haystack, needle, index) {
    for (let i = index + 1; i < haystack.length; index = i++) {
      if (haystack[i][COLUMN] !== needle) break;
    }
    return index;
  }
  function lowerBound(haystack, needle, index) {
    for (let i = index - 1; i >= 0; index = i--) {
      if (haystack[i][COLUMN] !== needle) break;
    }
    return index;
  }
  function memoizedState() {
    return {
      lastKey: -1,
      lastNeedle: -1,
      lastIndex: -1
    };
  }
  function memoizedBinarySearch(haystack, needle, state, key) {
    const { lastKey, lastNeedle, lastIndex } = state;
    let low = 0;
    let high = haystack.length - 1;
    if (key === lastKey) {
      if (needle === lastNeedle) {
        found = lastIndex !== -1 && haystack[lastIndex][COLUMN] === needle;
        return lastIndex;
      }
      if (needle >= lastNeedle) {
        low = lastIndex === -1 ? 0 : lastIndex;
      } else {
        high = lastIndex;
      }
    }
    state.lastKey = key;
    state.lastNeedle = needle;
    return state.lastIndex = binarySearch(haystack, needle, low, high);
  }
  function parse(map) {
    return typeof map === "string" ? JSON.parse(map) : map;
  }
  var LINE_GTR_ZERO = "`line` must be greater than 0 (lines start at line 1)";
  var COL_GTR_EQ_ZERO = "`column` must be greater than or equal to 0 (columns start at column 0)";
  var LEAST_UPPER_BOUND = -1;
  var GREATEST_LOWER_BOUND = 1;
  var TraceMap = class {
    constructor(map, mapUrl) {
      const isString = typeof map === "string";
      if (!isString && map._decodedMemo) return map;
      const parsed = parse(map);
      const { version, file, names, sourceRoot, sources, sourcesContent } = parsed;
      this.version = version;
      this.file = file;
      this.names = names || [];
      this.sourceRoot = sourceRoot;
      this.sources = sources;
      this.sourcesContent = sourcesContent;
      this.ignoreList = parsed.ignoreList || parsed.x_google_ignoreList || void 0;
      const resolve = resolver(mapUrl, sourceRoot);
      this.resolvedSources = sources.map(resolve);
      const { mappings } = parsed;
      if (typeof mappings === "string") {
        this._encoded = mappings;
        this._decoded = void 0;
      } else if (Array.isArray(mappings)) {
        this._encoded = void 0;
        this._decoded = maybeSort(mappings, isString);
      } else if (parsed.sections) {
        throw new Error(`TraceMap passed sectioned source map, please use FlattenMap export instead`);
      } else {
        throw new Error(`invalid source map: ${JSON.stringify(parsed)}`);
      }
      this._decodedMemo = memoizedState();
      this._bySources = void 0;
      this._bySourceMemos = void 0;
    }
  };
  function cast(map) {
    return map;
  }
  function decodedMappings(map) {
    var _a;
    return (_a = cast(map))._decoded || (_a._decoded = decode(cast(map)._encoded));
  }
  function originalPositionFor(map, needle) {
    let { line, column, bias } = needle;
    line--;
    if (line < 0) throw new Error(LINE_GTR_ZERO);
    if (column < 0) throw new Error(COL_GTR_EQ_ZERO);
    const decoded = decodedMappings(map);
    if (line >= decoded.length) return OMapping(null, null, null, null);
    const segments = decoded[line];
    const index = traceSegmentInternal(
      segments,
      cast(map)._decodedMemo,
      line,
      column,
      bias || GREATEST_LOWER_BOUND
    );
    if (index === -1) return OMapping(null, null, null, null);
    const segment = segments[index];
    if (segment.length === 1) return OMapping(null, null, null, null);
    const { names, resolvedSources } = map;
    return OMapping(
      resolvedSources[segment[SOURCES_INDEX]],
      segment[SOURCE_LINE] + 1,
      segment[SOURCE_COLUMN],
      segment.length === 5 ? names[segment[NAMES_INDEX]] : null
    );
  }
  function OMapping(source, line, column, name) {
    return { source, line, column, name };
  }
  function traceSegmentInternal(segments, memo, line, column, bias) {
    let index = memoizedBinarySearch(segments, column, memo, line);
    if (found) {
      index = (bias === LEAST_UPPER_BOUND ? upperBound : lowerBound)(segments, column, index);
    } else if (bias === LEAST_UPPER_BOUND) index++;
    if (index === -1 || index === segments.length) return -1;
    return index;
  }

  // dashboard/sourcemaps.js
  var MAX_MAP_BYTES = 10 * 1024 * 1024;
  function assetPath(value) {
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
  function stackFrames(stack) {
    return String(stack).split("\n").map((text) => {
      const match = text.match(/((?:https?:\/\/|\/)[^\s()]+):(\d+):(\d+)\)?\s*$/);
      if (!match) {
        return { text };
      }
      const line = Number(match[2]);
      const column = Number(match[3]);
      if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column) || line < 1 || column < 1) {
        return { text };
      }
      return { text, asset: assetPath(match[1]), line, column, location: match[0].replace(/\)\s*$/, "") };
    });
  }
  function parseMap(text) {
    if (typeof text !== "string" || new TextEncoder().encode(text).length > MAX_MAP_BYTES) {
      throw new Error("Choose a source map smaller than 10 MiB.");
    }
    const map = JSON.parse(text);
    if (!map || map.version !== 3 || !Array.isArray(map.sources) || !Array.isArray(map.names) || typeof map.mappings !== "string" || map.sections || !map.sources.every((source) => typeof source === "string") || !map.names.every((name) => typeof name === "string") || map.sourceRoot !== void 0 && typeof map.sourceRoot !== "string" || !/^[A-Za-z0-9+/,;]*$/.test(map.mappings)) {
      throw new Error("Unsupported source map. Choose a standard version 3 .map file.");
    }
    if (map.sourcesContent !== void 0 && (!Array.isArray(map.sourcesContent) || !map.sourcesContent.every((source) => source === null || typeof source === "string"))) {
      throw new Error("Invalid source content in map.");
    }
    let separators = 0;
    for (const character of map.mappings) {
      if (character === ";" || character === ",") {
        separators += 1;
        if (separators > 5e5) {
          throw new Error("Source map has too many lines or segments.");
        }
      }
    }
    for (const line of map.mappings.split(";")) {
      if (!line) {
        continue;
      }
      for (const segment of line.split(",")) {
        let fields = 0;
        let continued = false;
        for (const character of segment) {
          const digit = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(character);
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
        if (segments > 5e5 || ![1, 4, 5].includes(segment.length) || !segment.every((value) => Number.isSafeInteger(value) && value >= 0) || segment[0] < previous || segment.length > 1 && segment[1] >= map.sources.length || segment.length === 5 && segment[4] >= map.names.length) {
          throw new Error("Invalid or overly complex source map.");
        }
        previous = segment[0];
      }
    }
    return trace;
  }
  function checkMapAsset(trace, asset) {
    if (trace.file !== void 0 && trace.file !== null) {
      if (typeof trace.file !== "string" || trace.file.split("/").pop() !== asset.split("?")[0].split("/").pop()) {
        throw new Error("Map file does not match the selected asset. Choose its exact generated asset path.");
      }
    }
  }
  function mappedFrame(frame, trace) {
    if (!frame.asset) {
      return frame.text;
    }
    try {
      const original = originalPositionFor(trace, { line: frame.line, column: frame.column - 1 });
      if (original.source === null || original.line === null || original.column === null) {
        return frame.text;
      }
      const name = original.name ? ` [${original.name}]` : "";
      return frame.text.replace(frame.location, () => `${original.source}:${original.line}:${original.column + 1}`) + name;
    } catch {
      return frame.text;
    }
  }
  function openStore(indexedDB = globalThis.indexedDB) {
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
  async function mapRecord(action, project, release, asset, text, indexedDB) {
    if (!project || typeof release !== "string" || !release || !asset) {
      throw new Error("A project, exact sample release and asset path are required.");
    }
    const db = await openStore(indexedDB);
    try {
      return await new Promise((resolve, reject) => {
        const transaction = db.transaction("maps", action === "get" ? "readonly" : "readwrite");
        const store = transaction.objectStore("maps");
        const key = [String(project), release, asset];
        const request = action === "get" ? store.get(key) : action === "delete" ? store.delete(key) : store.put({ project: String(project), release, asset, text });
        transaction.oncomplete = () => resolve(request.result?.text || null);
        transaction.onerror = () => reject(new Error("Could not save or read local source maps. Browser storage may be full or unavailable."));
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
  function attach({ projectId, release, stack, container, onChange }) {
    const frames = stackFrames(stack);
    const assets = [...new Set(frames.map((frame) => frame.asset).filter(Boolean))];
    const traces = /* @__PURE__ */ new Map();
    const panel = element("details", "", "source-maps");
    panel.append(element("summary", "Private source maps"));
    panel.append(element("p", "Import hidden .map files from your build to read original frames. Maps stay in this browser; nothing is uploaded or fetched.", "sub"));
    panel.append(element("p", `Sample release: ${release || "not provided"}. Storage is separate for each project, release and exact asset path.`, "sub"));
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
      const mapped = frames.map((frame) => traces.has(frame.asset) ? mappedFrame(frame, traces.get(frame.asset)) : frame.text).join("\n");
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
      status.textContent = !release ? "Send a release with the event before importing maps. Unversioned samples cannot be matched safely." : "No supported generated stack locations in this sample.";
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
      status.textContent = failed ? "Some local maps could not be read. Import again or forget maps for this release." : traces.size ? `${traces.size} local map(s) loaded. Unmapped frames keep their raw locations.` : "Choose the exact generated asset, then import its .map file.";
      setBusy(false);
    }
    load();
  }
  async function forgetScope(project, release, indexedDB) {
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
  return __toCommonJS(sourcemaps_exports);
})();
