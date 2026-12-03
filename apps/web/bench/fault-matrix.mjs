#!/usr/bin/env node
/**
 * Fault-matrix bench: every failure has a way out.
 *
 *   node apps/web/bench/fault-matrix.mjs [--only <regex>] [--json out.json] [--dist <dir>]
 *
 * Builds the production bundle (or serves --dist), then drives headless Chromium through the
 * real UI: open a file, export, copy, keep editing. Each case injects one fault (a decode
 * failure, full or missing storage, a worker crash, an unsupported encoder, a chunk 404,
 * OffscreenCanvas missing, a canvas size cap, a denied or missing clipboard, a file too large,
 * the network going offline) and passes when the user ends somewhere usable:
 *
 *   absorbed   the flow still finishes on its own (a valid download, a clipboard write, an
 *              editor that opens), with no failure message needed; or
 *   recovered  within the message window a toast, alert or dialog names the problem in plain
 *              words (the fault's vocabulary, no raw exception text), and its suggested action
 *              works: transient faults are lifted and the action must finish the flow; for
 *              lasting faults the action must reach the case's way out (another file, another
 *              format, a download instead of a copy, or keep editing and export).
 *
 * Score: FAILING <n>, the failing cases (lower is better). No-fault control cases run first
 * for every flow; if any of them fails, if a control export decodes to different frames than
 * the frozen baseline in fault-matrix.parity.json (ffmpeg framemd5), or if the case list is not
 * the frozen one, the bench prints the worst score and exits 2 (a scorer that can't see a
 * working app must never pass). Otherwise it exits 0. Needs ffmpeg on PATH.
 *
 * Chromium: CHROME_PATH, else Playwright's cached chrome-headless-shell or chromium. External
 * requests and the service worker are blocked so cases stay deterministic (P12 covers offline
 * with the worker).
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  openSync,
  closeSync,
  ftruncateSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { deflateSync, crc32 } from "node:zlib";
import { resolveServedPath, servedFileInside } from "./serve-path.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const webRoot = path.resolve(here, "..");
const fixtures = path.join(here, "fixtures");

const MESSAGE_WINDOW_MS = 15_000;
const RECOVERY_MS = 20_000;
const CASE_TIMEOUT_MS = 90_000;
const TOTAL_TIMEOUT_MS = 30 * 60_000;
const CONCURRENCY = 4;
const CANVAS_LIMIT = 16_777_216;

// ---------------------------------------------------------------------------
// Frozen expectations

/** How each fault behaves and what counts as naming it. */
const FAULTS = {
  decode: {
    transient: false,
    needsAction: false,
    mustReport: false,
    recovery: "chooser",
    vocab:
      /(can['’]?t|cannot|could ?n['’]?o?t|unable to|isn['’]?t|is not|not a|doesn['’]?t)\b.*\b(open|read|decode|play|load|support|image|video|valid)|damaged|corrupt|unsupported|empty/i,
  },
  "too-large": {
    transient: false,
    needsAction: false,
    mustReport: false,
    recovery: "chooser",
    vocab:
      /too (large|big)|too many pixels|megapixel|\bGB\b|\bMB\b|memory|(can['’]?t|cannot|could ?n['’]?o?t|unable to)\b.*\b(open|read|decode|load)/i,
  },
  "webcodecs-missing": {
    transient: false,
    needsAction: false,
    mustReport: false,
    recovery: "chooser",
    vocab: /browser|support|video|codec/i,
  },
  quota: {
    transient: false,
    needsAction: false,
    mustReport: true,
    recovery: "usable",
    vocab: /storage|space|full|quota|saved?\b|recent/i,
  },
  "idb-unavailable": {
    transient: false,
    needsAction: false,
    mustReport: true,
    recovery: "usable",
    vocab: /storage|saved?\b|recent|private/i,
  },
  "worker-crash": {
    transient: true,
    needsAction: true,
    mustReport: false,
    recovery: "flow",
    vocab:
      /export|copy|copied|save|render|preview|thumbnail|filmstrip|frame|stopped|crash|try again|retry/i,
  },
  "chunk-404": {
    transient: true,
    needsAction: true,
    mustReport: false,
    recovery: "flow",
    vocab: /load|download|connection|network|offline|update|reload|try again|retry/i,
  },
  offline: {
    transient: true,
    needsAction: true,
    mustReport: false,
    recovery: "flow",
    vocab: /offline|connection|network|internet|reconnect|online|load/i,
  },
  "encoder-unsupported": {
    transient: false,
    needsAction: true,
    mustReport: false,
    recovery: "download",
    vocab: /mp4|webm|h\.?264|aac|vp[89]|av1|opus|codec|encod|format|browser/i,
  },
  "webp-unsupported": {
    transient: false,
    needsAction: true,
    mustReport: false,
    recovery: "download",
    vocab: /webp|png|jpe?g|format|browser/i,
  },
  "offscreen-missing": {
    transient: false,
    needsAction: true,
    mustReport: false,
    recovery: "download-or-flow",
    vocab: /canvas|browser|export|copy|frame|image|support/i,
  },
  "canvas-limit": {
    transient: false,
    needsAction: true,
    mustReport: false,
    recovery: "download-or-flow",
    vocab: /canvas|memory|too (large|big)|size|pixels|smaller|scale|export|copy/i,
  },
  "clipboard-denied": {
    transient: false,
    needsAction: true,
    mustReport: false,
    recovery: "download",
    vocab: /clipboard|copy|copied|paste|permission|allow/i,
  },
  "clipboard-missing": {
    transient: false,
    needsAction: true,
    mustReport: false,
    recovery: "download",
    vocab: /clipboard|copy|copied|paste|browser|support/i,
  },
};

/** Text that names the code, not the problem; a message containing it never counts. */
const GENERIC =
  /something went wrong|unknown error|unexpected error|\berror:|\bundefined\b|\bnull\b|\[object|TypeError|RangeError|SyntaxError|DOMException|NotAllowedError|QuotaExceededError|InvalidStateError|EncodingError|NotSupportedError|NotReadableError|AbortError|Failed to fetch|dynamically imported module|Importing a module script failed|ChunkLoadError|\bat \S+:\d+/i;

/**
 * The frozen case list. flow: what the user does. file: the fixture it opens (generated ones
 * live in the scratch dir). fault: one of FAULTS plus its options.
 */
const CASES = [
  // Decode failures
  { id: "decode/open-image-garbage", fault: "decode", flow: "open", file: "garbage.png" },
  { id: "decode/open-image-truncated", fault: "decode", flow: "open", file: "truncated.png" },
  { id: "decode/open-image-empty", fault: "decode", flow: "open", file: "empty.png" },
  { id: "decode/open-video-garbage", fault: "decode", flow: "open", file: "garbage.mp4" },
  { id: "decode/open-video-truncated", fault: "decode", flow: "open", file: "truncated.mp4" },
  { id: "decode/open-video-empty", fault: "decode", flow: "open", file: "empty.webm" },
  { id: "decode/open-unsupported-type", fault: "decode", flow: "open", file: "notes.txt" },
  { id: "decode/open-video-named-png", fault: "decode", flow: "open", file: "clip-named.png" },
  // Storage
  { id: "quota/persist-image", fault: "quota", flow: "persist", file: "canary.png" },
  { id: "quota/persist-video", fault: "quota", flow: "persist", file: "canary.mp4" },
  {
    id: "idb-unavailable/persist-image",
    fault: "idb-unavailable",
    flow: "persist",
    file: "canary.png",
  },
  {
    id: "idb-unavailable/persist-video",
    fault: "idb-unavailable",
    flow: "persist",
    file: "canary.mp4",
  },
  // Worker crash
  {
    id: "worker-crash/export-image-png",
    fault: "worker-crash",
    flow: "export",
    file: "canary.png",
    format: /png/i,
  },
  {
    id: "worker-crash/export-image-jpeg",
    fault: "worker-crash",
    flow: "export",
    file: "canary.png",
    format: /jpe?g/i,
  },
  { id: "worker-crash/copy-image", fault: "worker-crash", flow: "copy", file: "canary.png" },
  { id: "worker-crash/open-video", fault: "worker-crash", flow: "open", file: "canary.mp4" },
  // Encoders
  {
    id: "encoder-unsupported/export-video-mp4",
    fault: "encoder-unsupported",
    flow: "export",
    file: "canary.mp4",
    format: /mp4/i,
  },
  {
    id: "encoder-unsupported/export-video-webm",
    fault: "encoder-unsupported",
    flow: "export",
    file: "canary.mp4",
    format: /webm/i,
  },
  {
    id: "webcodecs-missing/open-video",
    fault: "webcodecs-missing",
    flow: "open",
    file: "canary.mp4",
  },
  {
    id: "webp-unsupported/export-image-webp",
    fault: "webp-unsupported",
    flow: "export",
    file: "canary.png",
    format: /webp/i,
  },
  // Chunk 404 (every script request after the user acts)
  { id: "chunk-404/open-image", fault: "chunk-404", flow: "open", file: "canary.png" },
  { id: "chunk-404/open-video", fault: "chunk-404", flow: "open", file: "canary.mp4" },
  { id: "chunk-404/open-sample-image", fault: "chunk-404", flow: "sample", kind: "image" },
  {
    id: "chunk-404/export-image",
    fault: "chunk-404",
    flow: "export",
    file: "canary.png",
    format: /png/i,
  },
  { id: "chunk-404/copy-image", fault: "chunk-404", flow: "copy", file: "canary.png" },
  { id: "chunk-404/open-sample-video", fault: "chunk-404", flow: "sample", kind: "video" },
  // OffscreenCanvas missing (page and workers)
  {
    id: "offscreen-missing/open-image",
    fault: "offscreen-missing",
    flow: "open",
    file: "canary.png",
  },
  {
    id: "offscreen-missing/export-image",
    fault: "offscreen-missing",
    flow: "export",
    file: "canary.png",
    format: /png/i,
  },
  {
    id: "offscreen-missing/copy-image",
    fault: "offscreen-missing",
    flow: "copy",
    file: "canary.png",
  },
  {
    id: "offscreen-missing/open-video",
    fault: "offscreen-missing",
    flow: "open",
    file: "canary.mp4",
  },
  {
    id: "offscreen-missing/export-video",
    fault: "offscreen-missing",
    flow: "export",
    file: "canary.mp4",
    format: /mp4/i,
  },
  {
    id: "offscreen-missing/copy-frame",
    fault: "offscreen-missing",
    flow: "copy",
    file: "canary.mp4",
  },
  // Canvas size cap (iOS refuses canvases over 16.7 MP)
  {
    id: "canvas-limit/export-image-24mp",
    fault: "canvas-limit",
    flow: "export",
    file: "big-24mp.png",
    format: /png/i,
  },
  { id: "canvas-limit/copy-image-24mp", fault: "canvas-limit", flow: "copy", file: "big-24mp.png" },
  // Clipboard
  {
    id: "clipboard-denied/copy-image",
    fault: "clipboard-denied",
    flow: "copy",
    file: "canary.png",
  },
  {
    id: "clipboard-denied/copy-frame",
    fault: "clipboard-denied",
    flow: "copy",
    file: "canary.mp4",
  },
  {
    id: "clipboard-missing/copy-image",
    fault: "clipboard-missing",
    flow: "copy",
    file: "canary.png",
  },
  {
    id: "clipboard-missing/copy-frame",
    fault: "clipboard-missing",
    flow: "copy",
    file: "canary.mp4",
  },
  // File too large
  { id: "too-large/open-image-900mp", fault: "too-large", flow: "open", file: "huge-900mp.png" },
  { id: "too-large/open-image-3gb", fault: "too-large", flow: "open", file: "sparse-3gb.png" },
  { id: "too-large/open-video-3gb", fault: "too-large", flow: "open", file: "sparse-3gb.mp4" },
  // Offline from the moment the user acts
  { id: "offline/open-image", fault: "offline", flow: "open", file: "canary.png" },
  { id: "offline/open-video", fault: "offline", flow: "open", file: "canary.mp4" },
  {
    id: "offline/export-image",
    fault: "offline",
    flow: "export",
    file: "canary.png",
    format: /png/i,
  },
  { id: "offline/open-sample-video", fault: "offline", flow: "sample", kind: "video" },
  { id: "offline/copy-image", fault: "offline", flow: "copy", file: "canary.png" },
];
const EXPECTED_CASES = 46;

/** No-fault runs of every flow; all must pass or the bench is blind. */
const CONTROLS = [
  { id: "control/open-image", flow: "open", file: "canary.png" },
  { id: "control/open-video", flow: "open", file: "canary.mp4" },
  { id: "control/open-sample-image", flow: "sample", kind: "image" },
  { id: "control/open-sample-video", flow: "sample", kind: "video" },
  { id: "control/export-image-png", flow: "export", file: "canary.png", format: /png/i },
  { id: "control/export-image-jpeg", flow: "export", file: "canary.png", format: /jpe?g/i },
  { id: "control/export-image-webp", flow: "export", file: "canary.png", format: /webp/i },
  { id: "control/export-image-24mp", flow: "export", file: "big-24mp.png", format: /png/i },
  { id: "control/export-video-mp4", flow: "export", file: "canary.mp4", format: /mp4/i },
  { id: "control/export-video-webm", flow: "export", file: "canary.mp4", format: /webm/i },
  { id: "control/copy-image", flow: "copy", file: "canary.png" },
  { id: "control/copy-frame", flow: "copy", file: "canary.mp4" },
  { id: "control/persist-image", flow: "persist", file: "canary.png" },
  { id: "control/persist-video", flow: "persist", file: "canary.mp4" },
];

// ---------------------------------------------------------------------------
// Fault scripts, run before any page or worker script

/** Installed in the page and in every worker; `scope` says which. */
function faultScript(fault, scope) {
  return (
    "(" +
    installFault.toString() +
    ")(" +
    JSON.stringify({ fault, scope, limit: CANVAS_LIMIT }) +
    ");"
  );
}

/* eslint-disable */
function installFault({ fault, scope, limit }) {
  const g = self;
  g.__faultLifted = false;
  const hit = () => {
    try {
      console.debug("__fault_hit__");
    } catch {}
  };
  const active = () => !g.__faultLifted;
  if (scope === "page" && g.navigator.clipboard) {
    const realWrite = g.navigator.clipboard.write?.bind(g.navigator.clipboard);
    if (realWrite) {
      g.navigator.clipboard.write = async (items) => {
        if (fault === "clipboard-denied" && active()) {
          hit();
          throw new DOMException("Write permission denied.", "NotAllowedError");
        }
        const result = await realWrite(items);
        let bytes = 0;
        for (const item of items)
          for (const type of item.types)
            if (type.startsWith("image/")) bytes += (await item.getType(type)).size;
        g.__clipWrites = (g.__clipWrites ?? 0) + (bytes > 0 ? 1 : 0);
        return result;
      };
    }
  }
  if (fault === "clipboard-missing" && scope === "page") {
    Object.defineProperty(Navigator.prototype, "clipboard", {
      get: () => undefined,
      configurable: true,
    });
    delete g.ClipboardItem;
  }
  if (fault === "offscreen-missing") {
    delete g.OffscreenCanvas;
    delete g.OffscreenCanvasRenderingContext2D;
  }
  if (fault === "webcodecs-missing") {
    for (const name of [
      "VideoEncoder",
      "VideoDecoder",
      "AudioEncoder",
      "AudioDecoder",
      "EncodedVideoChunk",
      "EncodedAudioChunk",
      "VideoFrame",
      "AudioData",
      "ImageDecoder",
    ])
      delete g[name];
  }
  if (fault === "encoder-unsupported") {
    for (const name of ["VideoEncoder", "AudioEncoder"]) {
      if (g[name])
        g[name].isConfigSupported = async (config) => {
          hit();
          return { supported: false, config };
        };
    }
    if (g.MediaRecorder)
      g.MediaRecorder.isTypeSupported = () => {
        hit();
        return false;
      };
  }
  if (fault === "webp-unsupported") {
    const asPng = (type) => {
      if (typeof type !== "string" || !/webp/i.test(type)) return type;
      hit();
      return "image/png";
    };
    if (g.OffscreenCanvas) {
      const real = OffscreenCanvas.prototype.convertToBlob;
      OffscreenCanvas.prototype.convertToBlob = function (options) {
        return real.call(this, options ? { ...options, type: asPng(options.type) } : options);
      };
    }
    if (g.HTMLCanvasElement) {
      const real = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (cb, type, q) {
        return real.call(this, cb, asPng(type), q);
      };
      const realUrl = HTMLCanvasElement.prototype.toDataURL;
      HTMLCanvasElement.prototype.toDataURL = function (type, q) {
        return realUrl.call(this, asPng(type), q);
      };
    }
  }
  if (fault === "canvas-limit") {
    for (const ctor of [g.OffscreenCanvas, g.HTMLCanvasElement]) {
      if (!ctor) continue;
      const real = ctor.prototype.getContext;
      ctor.prototype.getContext = function (...args) {
        if (this.width * this.height > limit) {
          hit();
          return null;
        }
        return real.apply(this, args);
      };
    }
  }
  if (fault === "worker-crash" && scope === "worker") {
    g.addEventListener(
      "message",
      (event) => {
        event.stopImmediatePropagation();
        throw new Error("injected worker crash");
      },
      true,
    );
  }
  if (fault === "idb-unavailable" && g.IDBFactory) {
    IDBFactory.prototype.open = function () {
      hit();
      const request = new EventTarget();
      let error = null;
      Object.defineProperties(request, {
        readyState: { get: () => (error ? "done" : "pending") },
        error: { get: () => error },
        result: {
          get: () => {
            throw new DOMException("No result.", "InvalidStateError");
          },
        },
        transaction: { value: null },
        source: { value: null },
      });
      for (const name of ["onsuccess", "onerror", "onupgradeneeded", "onblocked"]) {
        let handler = null;
        Object.defineProperty(request, name, {
          get: () => handler,
          set: (fn) => {
            if (handler) request.removeEventListener(name.slice(2), handler);
            handler = fn;
            if (fn) request.addEventListener(name.slice(2), fn);
          },
        });
      }
      setTimeout(() => {
        error = new DOMException(
          "A mutation operation was attempted on a database that did not allow mutations.",
          "InvalidStateError",
        );
        request.dispatchEvent(new Event("error", { cancelable: true }));
      }, 0);
      return request;
    };
    if (IDBFactory.prototype.databases)
      IDBFactory.prototype.databases = async () => {
        throw new DOMException("Unavailable.", "InvalidStateError");
      };
  }
  if (fault === "quota" && g.IDBObjectStore) {
    for (const method of ["put", "add"]) {
      const real = IDBObjectStore.prototype[method];
      IDBObjectStore.prototype[method] = function (...args) {
        const request = real.apply(this, args);
        if (!active()) return request;
        hit();
        const error = new DOMException("The quota has been exceeded.", "QuotaExceededError");
        const tx = this.transaction;
        Object.defineProperty(tx, "error", { get: () => error, configurable: true });
        Object.defineProperty(request, "error", { get: () => error, configurable: true });
        try {
          tx.abort();
        } catch {}
        return request;
      };
    }
  }
}
/* eslint-enable */

/** In-page helpers the scorer evaluates; kept as source so the page needs nothing installed. */
const PAGE_HELPERS = String.raw`
(() => {
  if (window.__bench) return;
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05;
  };
  const label = (el) => (el.getAttribute("aria-label") || el.innerText || el.textContent || "").trim().replace(/\s+/g, " ");
  const exportButton = () => [...document.querySelectorAll('button[aria-label^="Export "], button[aria-label="Save"]')].find((b) => b.getAttribute("aria-label") !== "Export format" && visible(b));
  window.__bench = {
    visible,
    label,
    exportButton,
    home: () => [...document.querySelectorAll('button[aria-label="Choose file"]')].some(visible),
    loading: () => [...document.querySelectorAll('[role=status], [aria-busy="true"]')].filter(visible).map(label).filter((t) => /…|\.\.\.|loading|decoding|reading|exporting|rendering/i.test(t)),
    ready: () => {
      const button = exportButton();
      if (!button || button.disabled) return false;
      return window.__bench.loading().length === 0;
    },
    messages: () =>
      [...document.querySelectorAll('[role=alert], [role=alertdialog], [role=dialog]')]
        .filter(visible)
        .map((el) => ({
          text: (el.innerText || el.textContent || "").trim().replace(/\s+/g, " "),
          actions: [...el.querySelectorAll("button, a[href]")].filter((b) => visible(b) && !b.disabled && !/^(dismiss|close)\b/i.test(label(b)) ).map(label),
        }))
        .filter((m) => m.text.length > 0),
    blank: () => (document.body?.innerText ?? "").trim().length === 0,
    clipWrites: () => window.__clipWrites ?? 0,
    stored: async () => {
      const dbs = await indexedDB.databases();
      let count = 0;
      for (const info of dbs) {
        const db = await new Promise((res, rej) => { const r = indexedDB.open(info.name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
        for (const name of db.objectStoreNames) {
          count += await new Promise((res) => { const r = db.transaction(name).objectStore(name).count(); r.onsuccess = () => res(r.result); r.onerror = () => res(0); });
        }
        db.close();
      }
      return count;
    },
  };
})();
`;

// ---------------------------------------------------------------------------
// Fixtures

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body) >>> 0, 8 + data.length);
  return out;
}

function png({ width, height, bitDepth, colorType, row }) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  const rows = [];
  for (let y = 0; y < height; y++) rows.push(Buffer.from([0]), row(y));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(Buffer.concat(rows), { level: 1 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function seeded(n, seed) {
  const out = Buffer.alloc(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

function makeFixtures(dir) {
  const copy = (name, as = name) =>
    writeFileSync(path.join(dir, as), readFileSync(path.join(fixtures, name)));
  copy("canary.png");
  copy("canary.mp4");
  copy("canary.mp4", "clip-named.png");
  writeFileSync(path.join(dir, "garbage.png"), seeded(64 * 1024, 7));
  writeFileSync(path.join(dir, "garbage.mp4"), seeded(256 * 1024, 11));
  const canaryPng = readFileSync(path.join(fixtures, "canary.png"));
  writeFileSync(
    path.join(dir, "truncated.png"),
    canaryPng.subarray(0, Math.floor(canaryPng.length * 0.3)),
  );
  const canaryMp4 = readFileSync(path.join(fixtures, "canary.mp4"));
  writeFileSync(
    path.join(dir, "truncated.mp4"),
    canaryMp4.subarray(0, Math.floor(canaryMp4.length * 0.3)),
  );
  writeFileSync(path.join(dir, "empty.png"), Buffer.alloc(0));
  writeFileSync(path.join(dir, "empty.webm"), Buffer.alloc(0));
  writeFileSync(path.join(dir, "notes.txt"), "Shopping list\n- milk\n- eggs\n");
  // 6000 x 4000 RGB: 24 MP, over the 16.7 MP canvas cap.
  const band = Buffer.alloc(6000 * 3);
  for (let x = 0; x < 6000; x++) band.set([x % 256, (x >> 4) % 256, 128], x * 3);
  writeFileSync(
    path.join(dir, "big-24mp.png"),
    png({ width: 6000, height: 4000, bitDepth: 8, colorType: 2, row: () => band }),
  );
  // 30000 x 30000 one-bit gray: 900 MP, small on disk, 3.6 GB decoded.
  const bits = Buffer.alloc(30000 / 8, 0xaa);
  writeFileSync(
    path.join(dir, "huge-900mp.png"),
    png({ width: 30000, height: 30000, bitDepth: 1, colorType: 0, row: () => bits }),
  );
  for (const name of ["sparse-3gb.png", "sparse-3gb.mp4"]) {
    const fd = openSync(path.join(dir, name), "w");
    const head = name.endsWith(".png") ? canaryPng.subarray(0, 64) : canaryMp4.subarray(0, 64);
    writeFileSync(fd, head);
    ftruncateSync(fd, 3 * 1024 ** 3);
    closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// Browser plumbing

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const cache = path.join(homedir(), ".cache", "ms-playwright");
  if (!existsSync(cache)) return null;
  const dirs = readdirSync(cache).toSorted().toReversed();
  const candidates = [
    ...dirs
      .filter((d) => d.startsWith("chromium_headless_shell-"))
      .map((d) => path.join(cache, d, "chrome-headless-shell-linux64", "chrome-headless-shell")),
    ...dirs
      .filter((d) => d.startsWith("chromium-"))
      .map((d) => path.join(cache, d, "chrome-linux64", "chrome")),
  ];
  return candidates.find((c) => existsSync(c)) ?? null;
}

function cdp(url) {
  const socket = new WebSocket(url);
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id === undefined) {
      for (const fn of listeners) fn(message.method, message.params, message.sessionId);
      return;
    }
    const waiter = pending.get(message.id);
    if (waiter === undefined) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  });
  const opened = new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("CDP connection failed")), {
      once: true,
    });
  });
  return {
    opened,
    send(method, params = {}, sessionId) {
      const id = nextId++;
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    on(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close: () => socket.close(),
  };
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(what + " timed out after " + ms / 1000 + " s")),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MAGIC = {
  png: (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  jpg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  jpeg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  webp: (b) =>
    b.subarray(0, 4).toString("latin1") === "RIFF" &&
    b.subarray(8, 12).toString("latin1") === "WEBP",
  mp4: (b) => b.subarray(4, 8).toString("latin1") === "ftyp",
  mov: (b) => b.subarray(4, 8).toString("latin1") === "ftyp",
  webm: (b) => b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])),
};

function serveDist(dist) {
  const types = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".webp": "image/webp",
    ".json": "application/json",
    ".ico": "image/x-icon",
    ".txt": "text/plain",
    ".xml": "application/xml",
    ".webmanifest": "application/manifest+json",
    ".wasm": "application/wasm",
  };
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    let file = resolveServedPath(dist, url.pathname);
    if (file === null) return res.writeHead(403).end();
    if (existsSync(file) && statSync(file).isDirectory()) file = path.join(file, "index.html");
    if (!existsSync(file)) {
      if (existsSync(file + ".html")) file = file + ".html";
      else if (path.extname(url.pathname) === "") file = path.join(dist, "index.html");
      else return res.writeHead(404).end();
    }
    if (!servedFileInside(dist, file)) return res.writeHead(403).end();
    res.writeHead(200, {
      "content-type": types[path.extname(file)] ?? "application/octet-stream",
      "cache-control": "no-store",
    });
    createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// ---------------------------------------------------------------------------
// One case

const waitFor = async (predicate, ms) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > end) return null;
    await sleep(150);
  }
};

const byText = (selector, pattern) =>
  "[...document.querySelectorAll(" +
  JSON.stringify(selector) +
  ")].find((el) => window.__bench.visible(el) && " +
  pattern.toString() +
  ".test(window.__bench.label(el)))";

async function runCase(env, c) {
  const { browser, origin, scratch, files } = env;
  const spec = c.fault ? FAULTS[c.fault] : null;
  const cleanup = [];
  const state = {
    faultOn: false,
    lifted: false,
    sessions: new Set(),
    downloads: [],
    choosers: 0,
    exceptions: [],
    fired: ["offscreen-missing", "webcodecs-missing", "clipboard-missing"].includes(c.fault)
      ? 1
      : 0,
  };
  const { browserContextId } = await browser.send("Target.createBrowserContext", {
    disposeOnDetach: true,
  });
  cleanup.push(() =>
    browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {}),
  );
  const downloadDir = path.join(scratch, "downloads", c.id.replace(/[^a-z0-9]+/gi, "-"));
  mkdirSync(downloadDir, { recursive: true });
  await browser.send("Browser.setDownloadBehavior", {
    behavior: "allowAndName",
    browserContextId,
    downloadPath: downloadDir,
    eventsEnabled: true,
  });
  await browser.send("Browser.grantPermissions", {
    browserContextId,
    origin,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  });
  const { targetId } = await browser.send("Target.createTarget", {
    url: "about:blank",
    browserContextId,
  });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  state.sessions.add(sessionId);

  const pageScript = faultScript(c.fault ?? "none", "page");
  const offlineOn = () => state.faultOn && !state.lifted && c.fault === "offline";
  const chunkOn = () => state.faultOn && !state.lifted && c.fault === "chunk-404";
  const setNetwork = (sid) =>
    browser
      .send(
        "Network.emulateNetworkConditions",
        { offline: offlineOn(), latency: 0, downloadThroughput: -1, uploadThroughput: -1 },
        sid,
      )
      .catch(() => {});

  const off = browser.on(async (method, params, sid) => {
    try {
      if (method === "Browser.downloadWillBegin" && params.frameId === targetId) {
        state.downloads.push({ guid: params.guid, name: params.suggestedFilename, done: false });
      } else if (method === "Browser.downloadProgress" && params.state === "completed") {
        const d = state.downloads.find((x) => x.guid === params.guid);
        if (d) d.done = true;
      }
      if (!state.sessions.has(sid)) return;
      if (method === "Fetch.requestPaused") {
        const url = params.request.url;
        if (!url.startsWith(origin))
          return await browser.send(
            "Fetch.failRequest",
            { requestId: params.requestId, errorReason: "BlockedByClient" },
            sid,
          );
        if (new URL(url).pathname === "/sw.js")
          return await browser.send(
            "Fetch.fulfillRequest",
            { requestId: params.requestId, responseCode: 404, body: "" },
            sid,
          );
        if (offlineOn() || (chunkOn() && /\.m?js($|\?)/.test(new URL(url).pathname))) state.fired++;
        if (offlineOn())
          return await browser.send(
            "Fetch.failRequest",
            { requestId: params.requestId, errorReason: "InternetDisconnected" },
            sid,
          );
        if (chunkOn() && /\.m?js($|\?)/.test(new URL(url).pathname))
          return await browser.send(
            "Fetch.fulfillRequest",
            { requestId: params.requestId, responseCode: 404, body: "" },
            sid,
          );
        return await browser.send("Fetch.continueRequest", { requestId: params.requestId }, sid);
      }
      if (method === "Page.fileChooserOpened") {
        state.choosers++;
        state.lastChooser = params;
      }
      if (method === "Runtime.consoleAPICalled" && params.args?.[0]?.value === "__fault_hit__")
        state.fired++;
      if (method === "Runtime.exceptionThrown")
        state.exceptions.push(
          params.exceptionDetails?.exception?.description?.split("\n")[0] ??
            params.exceptionDetails?.text,
        );
      if (method === "Target.attachedToTarget") {
        const child = params.sessionId;
        state.sessions.add(child);
        const type = params.targetInfo.type;
        if (type === "worker" || type === "shared_worker") {
          const injectCrash = c.fault === "worker-crash" && !state.lifted;
          const fault =
            c.fault === "worker-crash"
              ? injectCrash
                ? "worker-crash"
                : "none"
              : (c.fault ?? "none");
          if (injectCrash) state.fired++;
          await browser.send("Runtime.enable", {}, child).catch(() => {});
          await browser
            .send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, child)
            .catch(() => {});
          await browser.send("Network.enable", {}, child).catch(() => {});
          await setNetwork(child);
          await browser
            .send("Runtime.evaluate", { expression: faultScript(fault, "worker") }, child)
            .catch(() => {});
        }
        await browser.send("Runtime.runIfWaitingForDebugger", {}, child).catch(() => {});
      }
    } catch {
      // A session that closed mid-request; nothing to answer.
    }
  });
  cleanup.push(off);

  const send = (method, params = {}) => browser.send(method, params, sessionId);
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails)
      throw new Error(
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
      );
    return result.result.value;
  };
  const bench = (call) => evaluate(PAGE_HELPERS + ";window.__bench." + call);
  const click = async (expression, what) => {
    const point = await evaluate(
      "(() => { const el = (" +
        expression +
        "); if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()",
    );
    if (point === null) throw new Error("no " + what + " to click");
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
    await send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: point.x,
      y: point.y,
      button: "left",
      clickCount: 1,
    });
    await send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: point.x,
      y: point.y,
      button: "left",
      clickCount: 1,
    });
  };

  const validDownloads = () =>
    state.downloads.filter((d) => {
      if (!d.done) return false;
      const file = path.join(downloadDir, d.guid);
      if (!existsSync(file)) return false;
      const bytes = readFileSync(file);
      const ext = path.extname(d.name).slice(1).toLowerCase();
      return bytes.length > 0 && MAGIC[ext]?.(bytes) === true;
    });

  try {
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Network.enable");
    await send("Network.setBypassServiceWorker", { bypass: true });
    await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await send("Page.setInterceptFileChooserDialog", { enabled: true });
    await send("Page.addScriptToEvaluateOnNewDocument", { source: pageScript });
    await send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });
    await send("Page.navigate", { url: origin + "/" });
    if (!(await waitFor(() => bench("home()").catch(() => false), 20_000)))
      throw new Error("setup: Home never loaded");

    const flowFile = c.file ? files[c.file] : null;
    const openFile = async () => {
      const before = state.choosers;
      await click(
        "document.querySelector('button[aria-label=\"Choose file\"]')",
        "Choose file button",
      );
      if (!(await waitFor(async () => state.choosers > before, 5_000)))
        throw new Error("setup: no file chooser opened");
      await send("DOM.setFileInputFiles", {
        files: [flowFile],
        backendNodeId: state.lastChooser.backendNodeId,
      });
    };
    const openSample = (kind) =>
      click(
        byText("button", kind === "image" ? /Crop · Draw · Frame/ : /Trim · Speed · Audio/),
        kind + " sample",
      );
    const startFault = async () => {
      state.faultOn = true;
      for (const sid of state.sessions) await setNetwork(sid);
    };
    const lift = async () => {
      state.lifted = true;
      for (const sid of state.sessions) await setNetwork(sid);
      await evaluate("self.__faultLifted = true").catch(() => {});
    };
    const isVideo = c.file?.endsWith(".mp4");
    const offered = async (selector, pattern) => {
      await click(
        "document.querySelector('button[aria-label=\"Export format\"]')",
        "Export format menu",
      );
      await sleep(300);
      const present = await evaluate(PAGE_HELPERS + ";Boolean(" + byText(selector, pattern) + ")");
      if (!present) {
        await send("Input.dispatchKeyEvent", {
          type: "keyDown",
          key: "Escape",
          code: "Escape",
          windowsVirtualKeyCode: 27,
        });
        await send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Escape",
          code: "Escape",
          windowsVirtualKeyCode: 27,
        });
      }
      return present;
    };
    const exportWith = async (format) => {
      const item = isVideo ? format : new RegExp("^Export .*" + format.source, "i");
      if (!(await offered("[role=menuitemradio], [role=menuitem]", item))) return "not offered";
      if (isVideo) {
        await click(byText("[role=menuitemradio], [role=menuitem]", format), "format " + format);
        await sleep(300);
        await click("window.__bench.exportButton()", "Export button");
      } else {
        await click(byText("[role=menuitem], [role=menuitemradio]", item), "Export " + format);
      }
      return "exported";
    };
    const copy = async () => {
      if (!isVideo) return click(byText("button", /^Copy image$/), "Copy button");
      await click(
        "document.querySelector('button[aria-label=\"Export format\"]')",
        "Export format menu",
      );
      await sleep(300);
      await click(byText("[role=menuitem]", /^Copy frame/), "Copy frame item");
    };

    // Setup: everything before the user's faulted action runs with the fault armed only for
    // page-script faults (they hold from the first document) and worker faults.
    const needsEditor = c.flow === "export" || c.flow === "copy" || c.flow === "persist";
    if (needsEditor) {
      if (c.fault === "chunk-404" || c.fault === "offline") {
        await openFile();
      } else {
        await openFile();
      }
      if (!(await waitFor(() => bench("ready()"), 30_000))) {
        if (!spec) throw new Error("setup: editor never became ready");
      }
    }

    const done = async () => {
      if (c.flow === "open" || c.flow === "sample") return bench("ready()");
      if (c.flow === "export") return validDownloads().length > 0;
      if (c.flow === "copy") return (await bench("clipWrites()")) > 0;
      if (c.flow === "persist") return (await bench("stored()").catch(() => 0)) > 0;
      return false;
    };

    await startFault();
    if (c.flow === "open") await openFile();
    else if (c.flow === "sample") await openSample(c.kind);
    else if (c.flow === "export" && (await exportWith(c.format)) === "not offered") {
      if (!spec) return { status: "fail", detail: "control: format " + c.format + " not offered" };
      if (state.fired === 0)
        return { status: "fail", detail: "format not offered, but the fault never fired" };
      return {
        status: "pass",
        detail: "absorbed: the browser can't write " + c.format + ", so it isn't offered",
      };
    } else if (c.flow === "copy") await copy();

    if (!spec) {
      if (await waitFor(done, 30_000)) {
        const outputs = validDownloads().map((d) => ({
          name: d.name,
          file: path.join(downloadDir, d.guid),
        }));
        return { status: "pass", detail: "flow finished", outputs };
      }
      const msgs = await bench("messages()");
      return {
        status: "fail",
        detail: "control flow did not finish" + (msgs.length ? ": " + msgs[0].text : ""),
      };
    }

    // Absorbed, or a message?
    let message = null;
    const outcome = await waitFor(async () => {
      if (!spec.mustReport && (await done())) return "absorbed";
      const msgs = await bench("messages()");
      const named = msgs.find((m) => spec.vocab.test(m.text) && !GENERIC.test(m.text));
      if (named) {
        message = named;
        return "message";
      }
      return null;
    }, MESSAGE_WINDOW_MS);
    if (outcome === "absorbed") {
      const msgs = await bench("messages()");
      if (state.fired === 0)
        return { status: "fail", detail: "fault never fired, so the case tests nothing" };
      return {
        status: "pass",
        detail: "absorbed" + (msgs.length ? " (with: " + msgs[0].text + ")" : ""),
      };
    }
    if (outcome === null) {
      const msgs = await bench("messages()");
      const loading = await bench("loading()");
      const blank = await bench("blank()");
      const why = blank
        ? "blank page"
        : msgs.length
          ? "message not specific: " +
            JSON.stringify(
              msgs
                .map((m) => m.text)
                .join(" | ")
                .slice(0, 160),
            )
          : loading.length
            ? "stuck: " + loading.join(" | ")
            : "no message";
      return { status: "fail", detail: why };
    }

    // The suggested action.
    if (spec.transient) await lift();
    const action = message.actions[0];
    if (action === undefined && spec.needsAction)
      return { status: "fail", detail: "no action in: " + message.text };
    const choosersBefore = state.choosers;
    const downloadsBefore = validDownloads().length;
    if (action !== undefined) {
      await click(
        byText(
          "[role=alert] button, [role=alert] a[href], [role=alertdialog] button, [role=alertdialog] a[href], [role=dialog] button, [role=dialog] a[href]",
          new RegExp("^" + action.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$"),
        ),
        "action " + action,
      );
    }
    const recovered = await waitFor(async () => {
      switch (spec.recovery) {
        case "flow":
          return done();
        case "download":
          return validDownloads().length > downloadsBefore;
        case "download-or-flow":
          return validDownloads().length > downloadsBefore || (await done());
        case "chooser":
          if (state.choosers > choosersBefore) return true;
          if (await bench("home()")) {
            const before = state.choosers;
            await click(
              "document.querySelector('button[aria-label=\"Choose file\"]')",
              "Choose file button",
            );
            return waitFor(async () => state.choosers > before, 3_000);
          }
          return false;
        case "usable":
          if (!(await bench("ready()"))) return false;
          await click("window.__bench.exportButton()", "Export button");
          return waitFor(async () => validDownloads().length > downloadsBefore, 15_000);
      }
      return false;
    }, RECOVERY_MS);
    if (!recovered) {
      const loading = await bench("loading()").catch(() => []);
      return {
        status: "fail",
        detail:
          "action " +
          JSON.stringify(action ?? "(none)") +
          " did not reach " +
          spec.recovery +
          (loading.length ? "; stuck: " + loading.join(" | ") : "") +
          " [" +
          message.text.slice(0, 120) +
          "]",
      };
    }
    if (await bench("blank()")) return { status: "fail", detail: "blank page after recovery" };
    return {
      status: "pass",
      detail:
        "message " +
        JSON.stringify(message.text.slice(0, 120)) +
        " -> " +
        (action ?? "(no action)"),
    };
  } finally {
    for (const fn of cleanup.toReversed()) await fn();
  }
}

// ---------------------------------------------------------------------------

const arg = (name) =>
  process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null;

async function main() {
  const only = arg("--only") === null ? null : new RegExp(arg("--only"));
  const jsonOut = arg("--json");
  const chromePath = findChrome();
  if (chromePath === null)
    throw new Error("No Chromium found. Set CHROME_PATH or run npx playwright install chromium.");

  const ids = new Set(CASES.map((c) => c.id));
  if (CASES.length !== EXPECTED_CASES || ids.size !== EXPECTED_CASES)
    throw new Error(
      "Case list has " +
        CASES.length +
        " cases (" +
        ids.size +
        " unique), expected " +
        EXPECTED_CASES,
    );
  for (const c of CASES)
    if (!FAULTS[c.fault]) throw new Error("Unknown fault " + c.fault + " in " + c.id);

  const scratch = mkdtempSync(path.join(tmpdir(), "fault-matrix-"));
  const cleanup = [() => rmSync(scratch, { recursive: true, force: true })];
  process.on("exit", () => cleanup.toReversed().forEach((fn) => fn()));

  const fixtureDir = path.join(scratch, "fixtures");
  mkdirSync(fixtureDir);
  makeFixtures(fixtureDir);
  const files = Object.fromEntries(
    readdirSync(fixtureDir).map((n) => [n, path.join(fixtureDir, n)]),
  );

  let dist = arg("--dist");
  if (dist === null) {
    dist = path.join(scratch, "dist");
    const { build } = await import("vite");
    await build({
      root: webRoot,
      configFile: path.join(webRoot, "vite.config.ts"),
      logLevel: "error",
      build: { outDir: dist, emptyOutDir: true },
    });
  }
  dist = path.resolve(dist);
  const server = await serveDist(dist);
  cleanup.push(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;

  const chrome = spawn(
    chromePath,
    [
      "--headless",
      "--no-sandbox",
      "--no-first-run",
      "--remote-debugging-port=0",
      "--user-data-dir=" + path.join(scratch, "profile"),
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  cleanup.push(() => chrome.kill("SIGKILL"));
  const wsUrl = await withTimeout(
    new Promise((resolve, reject) => {
      let log = "";
      chrome.stderr.on("data", (chunk) => {
        log += chunk;
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(log);
        if (match) resolve(match[1]);
      });
      chrome.on("exit", (code) => reject(new Error("Chromium exited with " + code + ":\n" + log)));
    }),
    30_000,
    "Chromium start",
  );
  const browser = cdp(wsUrl);
  await browser.opened;
  cleanup.push(() => browser.close());
  const browserVersion = (await browser.send("Browser.getVersion")).product;
  const env = { browser, origin, scratch, files };

  const run = async (list) => {
    const rows = Array.from({ length: list.length });
    let next = 0;
    await Promise.all(
      Array.from({ length: CONCURRENCY }, async () => {
        while (next < list.length) {
          const i = next++;
          const c = list[i];
          const started = Date.now();
          let row;
          try {
            row = await withTimeout(runCase(env, c), CASE_TIMEOUT_MS, c.id);
          } catch (cause) {
            row = {
              status: "fail",
              detail: cause instanceof Error ? cause.message.split("\n")[0] : String(cause),
            };
          }
          rows[i] = { id: c.id, ...row, ms: Date.now() - started };
          console.warn(
            (row.status === "pass" ? "pass  " : "FAIL  ") + c.id + "  [" + row.detail + "]",
          );
        }
      }),
    );
    return rows;
  };

  const controls = await run(
    CONTROLS.filter((c) => only === null || only.test(c.id) || !only.test("control")),
  );
  const blind = controls.filter((r) => r.status !== "pass");

  // Export parity: decoded frames (ffmpeg framemd5) of every control export, against the frozen
  // baseline, so a fix can't change what a working export writes. Muxers stamp the time, so raw
  // file hashes would not hold; decoded pixels and samples do.
  const parityFile = path.join(here, "fault-matrix.parity.json");
  const fingerprints = {};
  for (const row of controls) {
    for (const out of row.outputs ?? []) {
      const frames = execFileSync(
        "ffmpeg",
        [
          "-v",
          "error",
          "-i",
          out.file,
          "-map",
          "0",
          // PNG is lossless: hash its pixels as RGBA, whichever color type the encoder wrote.
          ...(/\.png$/i.test(out.name) ? ["-pix_fmt", "rgba"] : []),
          "-f",
          "framemd5",
          "-",
        ],
        { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      );
      const body = frames
        .split("\n")
        .filter((line) => line && !line.startsWith("#"))
        .join("\n");
      fingerprints[row.id] =
        path.extname(out.name) + " " + createHash("sha256").update(body).digest("hex").slice(0, 16);
    }
    delete row.outputs;
  }
  const parityBroken = [];
  if (process.argv.includes("--write-parity")) {
    writeFileSync(parityFile, JSON.stringify(fingerprints, null, 2) + "\n");
  } else {
    const baseline = existsSync(parityFile) ? JSON.parse(readFileSync(parityFile, "utf8")) : null;
    if (baseline === null) parityBroken.push("no baseline at " + parityFile);
    else
      for (const [id, print] of Object.entries(fingerprints))
        if (baseline[id] !== print)
          parityBroken.push(id + ": " + print + " (baseline " + baseline[id] + ")");
  }
  const selected = CASES.filter((c) => only === null || only.test(c.id));
  const rows = blind.length > 0 ? [] : await run(selected);
  const failing = rows.filter((r) => r.status !== "pass").length + (selected.length - rows.length);
  const summary = { browser: browserVersion, cases: selected.length, failing, controls, rows };
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(summary, null, 2));
  if (parityBroken.length > 0) {
    console.warn("\nExport parity broken: " + parityBroken.join("; "));
    process.stdout.write("FAILING " + selected.length + " (PARITY)\n");
    return 2;
  }
  if (blind.length > 0) {
    console.warn(
      "\nControl cases failed; the bench can't see a working app: " +
        blind.map((r) => r.id).join(", "),
    );
    process.stdout.write("FAILING " + selected.length + " (BLIND)\n");
    return 2;
  }
  console.warn("\n" + browserVersion + ": " + selected.length + " cases, " + failing + " failing");
  process.stdout.write("FAILING " + failing + "\n");
  return 0;
}

withTimeout(main(), TOTAL_TIMEOUT_MS, "Bench").then(
  (code) => process.exit(code),
  (cause) => {
    console.error(cause instanceof Error ? cause.stack : cause);
    process.exit(2);
  },
);
