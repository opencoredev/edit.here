#!/usr/bin/env node
/**
 * Export-cancel bench: every export can be cancelled at any point, and editing goes on.
 *
 *   node apps/web/bench/export-cancel.mjs [--only <regex>] [--no-holdout] [--json out.json]
 *                                         [--dist <dir>] [--write-parity]
 *
 * Builds the production bundle (or serves --dist) and drives a pinned headless Chromium over the
 * DevTools protocol through the real UI: open a fixture, edit it, export or copy, and cancel.
 * A script installed in the page and in every worker before any app code gates one browser API
 * per case (a fixed checkpoint) and holds the export there, so the cancel lands at the same
 * point on every run:
 *
 *   bitmap  the page copies the picture for the export worker (createImageBitmap)
 *   encode  a canvas encodes the file (OffscreenCanvas.convertToBlob, HTMLCanvasElement.toBlob),
 *           or the worker's PNG encoder compresses it (CompressionStream)
 *   probe   the video exporter asks what the browser can encode (*Encoder.isConfigSupported)
 *   decode  a decoded frame arrives for re-encoding (VideoDecoder output, at a fraction of all)
 *   flush   the video encoder drains its last frames (VideoEncoder.flush)
 *   read    the exporter reads the source file (ReadableStreamDefaultReader.read, at a fraction)
 *
 * Paths: the image export worker, the image export on the page (no OffscreenCanvas), the video
 * re-encode, the video copy-trim (same codec, in point on a keyframe) and the clipboard copies
 * (image and video frame). A case passes when all of these hold:
 *
 *   - the checkpoint is reached and holds the export (nothing is written before the cancel);
 *   - cancel works: by Escape, or by clicking a visible control named Cancel or Stop that is on
 *     screen while the export runs (the case says which);
 *   - within 3 s, with the export still held at its checkpoint, the editor is back to editing:
 *     the Export button works and no Cancel control or progress status is left;
 *   - after the checkpoint is released, no download starts and nothing lands on the clipboard
 *     (for longer than the flow's own export takes), and the exporter does no more gated work
 *     from 1.5 s after the release;
 *   - no failure message (error toast, alert) appears for the cancel;
 *   - the next export or copy writes exactly one file whose decoded pixels and samples (ffmpeg
 *     framemd5, or the clipboard PNG's pixels) equal the uncancelled export of the same edits,
 *     so the edits survived and the next export works.
 *
 * Score: FAILING <n>, the failing main cases (lower is better); a case not run (--only) counts
 * as failing. HOLDOUT <passed>/<total> reports the holdout cases, which are not part of the score
 * and run unless --no-holdout. Controls run every flow first without a cancel; if one fails, if
 * a flow takes the wrong path (copy-trim vs re-encode, worker vs page), if a checkpoint's API is
 * never called, if a control's output differs from the frozen baseline in
 * export-cancel.parity.json, or if the case list, fixtures or browser differ from the frozen
 * ones, the bench prints the worst score and exits 2 (a scorer that can't see a working app must
 * never pass). Needs ffmpeg on PATH.
 *
 * Chromium: CHROME_PATH, else Playwright's chrome-headless-shell build 1255 (pinned; the parity
 * file records its version). External requests and the service worker are blocked.
 */
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { resolveServedPath, servedFileInside } from "./serve-path.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const webRoot = path.resolve(here, "..");
const fixtureDir = path.join(here, "fixtures", "cancel");

const CHECKPOINT_MS = 20_000;
const HOLD_PROBE_MS = 1_000;
const CANCEL_CONTROL_MS = 2_000;
const BACK_TO_EDITING_MS = 3_000;
const WORK_SETTLE_MS = 1_500;
const MIN_LATE_MS = 5_000;
const DONE_MS = 60_000;
const IDLE_MS = 3_000;
const CASE_TIMEOUT_MS = 180_000;
const TOTAL_TIMEOUT_MS = 40 * 60_000;
const CONCURRENCY = 3;
const PINNED_BUILD = "chromium_headless_shell-1255";

// ---------------------------------------------------------------------------
// Frozen expectations

/** sha256 of each fixture; a changed fixture makes the bench blind. */
const FIXTURES = {
  "cancel.mp4": "3b90db745810522b2207810eea0b8b159e7c56ba82e86a700af866237bf78916",
  "cancel.png": "3b81f31d410a8093ab7c051b4048a443b0ddd71cde011971b59fa66daff8201d",
};

/**
 * What the user does before the export and how it runs. expect checks the control took the
 * path the flow is named for, from the gated calls it made (scope:hook counts).
 */
const FLOWS = {
  "image-worker-png": {
    file: "cancel.png",
    edits: "image",
    action: "export",
    format: /png/i,
    expect: { "worker:encode": ">0", "page:encode": 0 },
  },
  "image-worker-jpeg": {
    file: "cancel.png",
    edits: "image",
    action: "export",
    format: /jpe?g/i,
    expect: { "worker:encode": ">0", "page:encode": 0 },
  },
  "image-worker-webp": {
    file: "cancel.png",
    edits: "image",
    action: "export",
    format: /webp/i,
    expect: { "worker:encode": ">0", "page:encode": 0 },
  },
  "image-page-png": {
    file: "cancel.png",
    edits: "image",
    action: "export",
    format: /png/i,
    noOffscreen: true,
    expect: { "page:encode": ">0", "worker:encode": 0 },
  },
  "image-page-webp": {
    file: "cancel.png",
    edits: "image",
    action: "export",
    format: /webp/i,
    noOffscreen: true,
    expect: { "page:encode": ">0", "worker:encode": 0 },
  },
  "video-encode-mp4": {
    file: "cancel.mp4",
    edits: "rotate",
    action: "export",
    format: /mp4/i,
    expect: { decode: ">0", flush: ">0", frames: ">0", probe: ">0" },
  },
  "video-encode-webm": {
    file: "cancel.mp4",
    edits: "rotate",
    action: "export",
    format: /webm/i,
    expect: { decode: ">0", flush: ">0", frames: ">0", probe: ">0" },
  },
  "video-copy-mp4": {
    file: "cancel.mp4",
    edits: "trim",
    action: "export",
    format: /mp4/i,
    expect: { decode: 0, flush: 0, frames: 0, read: ">0" },
  },
  "copy-image": {
    file: "cancel.png",
    edits: "image",
    action: "copy",
    expect: { "worker:encode": ">0" },
  },
  "copy-frame": {
    file: "cancel.mp4",
    edits: "rotate",
    action: "copy",
    expect: { "page:encode": ">0" },
  },
};

/**
 * The frozen case list. hook: the gated API; scope: where it must be called (page, worker or
 * any); at: 0 for its first call after the export starts, else that fraction of the calls the
 * control made; cancel: escape or click; variant reexport: export again right after the cancel,
 * while the cancelled export is still held.
 */
const CASES = [
  {
    id: "image-worker/png/bitmap",
    flow: "image-worker-png",
    hook: "bitmap",
    scope: "page",
    at: 0,
    cancel: "click",
  },
  {
    id: "image-worker/png/encode",
    flow: "image-worker-png",
    hook: "encode",
    scope: "worker",
    at: 0,
    cancel: "escape",
  },
  {
    id: "image-worker/jpeg/encode",
    flow: "image-worker-jpeg",
    hook: "encode",
    scope: "worker",
    at: 0,
    cancel: "click",
  },
  {
    id: "image-page/png/encode",
    flow: "image-page-png",
    hook: "encode",
    scope: "page",
    at: 0,
    cancel: "escape",
  },
  {
    id: "image-page/webp/encode",
    flow: "image-page-webp",
    hook: "encode",
    scope: "page",
    at: 0,
    cancel: "click",
  },
  {
    id: "video-encode/mp4/probe",
    flow: "video-encode-mp4",
    hook: "probe",
    scope: "any",
    at: 0,
    cancel: "click",
  },
  {
    id: "video-encode/mp4/decode-mid",
    flow: "video-encode-mp4",
    hook: "decode",
    scope: "any",
    at: 0.5,
    cancel: "escape",
  },
  {
    id: "video-encode/mp4/flush",
    flow: "video-encode-mp4",
    hook: "flush",
    scope: "any",
    at: 0,
    cancel: "click",
  },
  {
    id: "video-copy/mp4/read-first",
    flow: "video-copy-mp4",
    hook: "read",
    scope: "any",
    at: 0,
    cancel: "escape",
  },
  {
    id: "video-copy/mp4/read-last",
    flow: "video-copy-mp4",
    hook: "read",
    scope: "any",
    at: 1,
    cancel: "click",
  },
  {
    id: "copy-image/encode",
    flow: "copy-image",
    hook: "encode",
    scope: "worker",
    at: 0,
    cancel: "escape",
  },
  {
    id: "copy-frame/encode",
    flow: "copy-frame",
    hook: "encode",
    scope: "page",
    at: 0,
    cancel: "click",
  },
];
const EXPECTED_CASES = 12;

/** Held out: reported apart from the score, so a fix can't be tuned to them. */
const HOLDOUT = [
  {
    id: "holdout/image-worker/webp/encode",
    flow: "image-worker-webp",
    hook: "encode",
    scope: "worker",
    at: 0,
    cancel: "escape",
  },
  {
    id: "holdout/video-encode/webm/decode-early",
    flow: "video-encode-webm",
    hook: "decode",
    scope: "any",
    at: 0.25,
    cancel: "click",
  },
  {
    id: "holdout/video-copy/mp4/reexport",
    flow: "video-copy-mp4",
    hook: "read",
    scope: "any",
    at: 0,
    cancel: "click",
    variant: "reexport",
  },
  {
    id: "holdout/copy-image/bitmap",
    flow: "copy-image",
    hook: "bitmap",
    scope: "page",
    at: 0,
    cancel: "click",
  },
  {
    id: "holdout/image-worker/png/reexport",
    flow: "image-worker-png",
    hook: "encode",
    scope: "worker",
    at: 0,
    cancel: "escape",
    variant: "reexport",
  },
  {
    id: "holdout/copy-frame/encode-escape",
    flow: "copy-frame",
    hook: "encode",
    scope: "page",
    at: 0,
    cancel: "escape",
  },
];
const EXPECTED_HOLDOUT = 6;

/** A message that reports the cancel as a failure. */
const FAILURE =
  /fail|error|went wrong|couldn['’]?t|could not|can['’]?t|cannot|unable|problem|crash/i;

// ---------------------------------------------------------------------------
// Checkpoint hooks, run before any page or worker script

function hookScript(options) {
  return "(" + installHooks.toString() + ")(" + JSON.stringify(options) + ");";
}

/* eslint-disable */
function installHooks({ scope, noOffscreen }) {
  const g = self;
  if (g.__xc) return;
  // Media preview workers (the filmstrip) are not export paths.
  if (scope === "worker" && /filmstrip/i.test(String(g.name) + " " + String(g.location?.href)))
    return;
  const s = {
    scope,
    armed: null,
    counts: {},
    fired: null,
    released: false,
    clips: [],
    clipCalls: 0,
  };
  g.__xc = s;
  s.arm = (spec) => {
    s.armed = spec;
    s.counts = {};
    s.fired = null;
    s.released = spec === null || spec.hook === "none";
  };
  s.release = () => {
    s.released = true;
  };
  s.report = () => JSON.stringify({ scope, counts: s.counts, fired: s.fired, clips: s.clips });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const hit = (hook) => {
    const n = (s.counts[hook] = (s.counts[hook] ?? 0) + 1);
    const a = s.armed;
    if (a === null || s.fired !== null || a.hook !== hook || n !== a.nth) return false;
    if (a.scope !== "any" && a.scope !== scope) return false;
    s.fired = hook;
    console.debug("__xc_checkpoint__", hook, scope);
    return true;
  };
  const held = async () => {
    while (!s.released) await wait(20);
  };
  const gate = async (hook) => {
    if (hit(hook)) await held();
  };
  // Home's recent-project thumbnails (longest edge 320 px) are encoded when the workspace saves;
  // they are not exports.
  const thumbnail = (canvas) => Math.max(canvas.width, canvas.height) <= 320;

  if (noOffscreen && scope === "page") {
    delete g.OffscreenCanvas;
    delete g.OffscreenCanvasRenderingContext2D;
  }
  const realBitmap = g.createImageBitmap;
  if (realBitmap) {
    g.createImageBitmap = async function (...args) {
      await gate("bitmap");
      return realBitmap.apply(g, args);
    };
  }
  if (g.OffscreenCanvas) {
    const real = OffscreenCanvas.prototype.convertToBlob;
    OffscreenCanvas.prototype.convertToBlob = async function (options) {
      if (!thumbnail(this)) await gate("encode");
      return real.call(this, options);
    };
  }
  if (g.CompressionStream) {
    // The export worker's PNG encoder (png-encode.ts) deflates through CompressionStream; its
    // first write waits at the checkpoint.
    const Real = g.CompressionStream;
    g.CompressionStream = class {
      constructor(format) {
        const real = new Real(format);
        const gated = new TransformStream({ start: () => gate("encode") });
        void gated.readable.pipeTo(real.writable).catch(() => {});
        this.readable = real.readable;
        this.writable = gated.writable;
      }
    };
  }
  if (g.HTMLCanvasElement) {
    const real = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
      const canvas = this;
      void (thumbnail(canvas) ? Promise.resolve() : gate("encode")).then(() =>
        real.call(canvas, callback, type, quality),
      );
    };
  }
  for (const name of ["VideoEncoder", "AudioEncoder"]) {
    const ctor = g[name];
    if (!ctor) continue;
    const real = ctor.isConfigSupported;
    ctor.isConfigSupported = async function (config) {
      await gate("probe");
      return real.call(this, config);
    };
  }
  if (g.VideoEncoder) {
    const realFlush = VideoEncoder.prototype.flush;
    VideoEncoder.prototype.flush = async function () {
      await gate("flush");
      return realFlush.call(this);
    };
    const realEncode = VideoEncoder.prototype.encode;
    VideoEncoder.prototype.encode = function (...args) {
      s.counts.frames = (s.counts.frames ?? 0) + 1;
      return realEncode.apply(this, args);
    };
  }
  if (g.VideoDecoder) {
    const Real = g.VideoDecoder;
    class GatedVideoDecoder extends Real {
      constructor(init) {
        const queue = [];
        const box = { holding: false, closed: false };
        const output = init.output;
        super({
          ...init,
          output: (frame) => {
            if (!box.holding && hit("decode")) {
              box.holding = true;
              void held().then(() => {
                box.holding = false;
                for (const f of queue.splice(0)) {
                  if (box.closed) f.close();
                  else output(f);
                }
              });
            }
            if (box.holding) queue.push(frame);
            else output(frame);
          },
        });
        this.__box = box;
        this.__queue = queue;
      }
      async flush() {
        await super.flush();
        while (this.__box.holding) await wait(20);
      }
      reset() {
        for (const f of this.__queue.splice(0)) f.close();
        return super.reset();
      }
      close() {
        this.__box.closed = true;
        for (const f of this.__queue.splice(0)) f.close();
        return super.close();
      }
    }
    g.VideoDecoder = GatedVideoDecoder;
  }
  if (g.ReadableStreamDefaultReader) {
    const real = ReadableStreamDefaultReader.prototype.read;
    ReadableStreamDefaultReader.prototype.read = function () {
      const reader = this;
      return gate("read").then(() => real.call(reader));
    };
  }
  if (scope === "page" && g.navigator.clipboard?.write) {
    const clipboard = g.navigator.clipboard;
    const realWrite = clipboard.write.bind(clipboard);
    clipboard.write = async (items) => {
      s.clipCalls++;
      const result = await realWrite(items);
      for (const item of items) {
        for (const type of item.types) {
          if (!type.startsWith("image/")) continue;
          const blob = await item.getType(type);
          const bitmap = await realBitmap.call(g, blob);
          const canvas = document.createElement("canvas");
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(bitmap, 0, 0);
          const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", pixels));
          const hex = [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
          s.clips.push({
            type,
            print: type + " " + bitmap.width + "x" + bitmap.height + " " + hex.slice(0, 16),
          });
        }
      }
      return result;
    };
  }
}

/** In-page helpers the scorer evaluates; kept as source so the page needs nothing installed. */
function pageHelpers() {
  if (window.__bench) return;
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05;
  };
  const label = (el) =>
    (el.getAttribute("aria-label") || el.innerText || el.textContent || "")
      .trim()
      .replace(/\s+/g, " ");
  const exportButton = () =>
    [...document.querySelectorAll('button[aria-label^="Export "], button[aria-label="Save"]')].find(
      (b) => b.getAttribute("aria-label") !== "Export format" && visible(b),
    );
  const cancelControl = () =>
    [...document.querySelectorAll("button, [role=button]")].find(
      (b) => visible(b) && !b.disabled && /^(cancel|stop)\b/i.test(label(b)),
    );
  const loading = () =>
    [...document.querySelectorAll('[role=status], [aria-busy="true"]')]
      .filter(visible)
      .map(label)
      .filter((t) =>
        /…|\.\.\.|loading|decoding|reading|exporting|rendering|encoding|copying/i.test(t),
      );
  const ready = () => {
    const button = exportButton();
    if (!button || button.disabled) return false;
    return loading().length === 0;
  };
  window.__bench = {
    visible,
    label,
    exportButton,
    cancelControl,
    loading,
    ready,
    hasCancel: () => Boolean(cancelControl()),
    editing: () => ready() && !cancelControl(),
    home: () => [...document.querySelectorAll('button[aria-label="Choose file"]')].some(visible),
    messages: () =>
      [...document.querySelectorAll("[role=alert], [role=alertdialog], [role=dialog]")]
        .filter(visible)
        .map((el) => (el.innerText || el.textContent || "").trim().replace(/\s+/g, " "))
        .filter((t) => t.length > 0),
    time: () => document.querySelector("video")?.currentTime ?? null,
  };
}
/* eslint-enable */
const PAGE_HELPERS = "(" + pageHelpers.toString() + ")();";

// ---------------------------------------------------------------------------
// Plumbing

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const file = path.join(
    homedir(),
    ".cache",
    "ms-playwright",
    PINNED_BUILD,
    "chrome-headless-shell-linux64",
    "chrome-headless-shell",
  );
  return existsSync(file) ? file : null;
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

const waitFor = async (predicate, ms) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > end) return null;
    await sleep(100);
  }
};

const byText = (selector, pattern) =>
  "[...document.querySelectorAll(" +
  JSON.stringify(selector) +
  ")].find((el) => window.__bench.visible(el) && " +
  pattern.toString() +
  ".test(window.__bench.label(el)))";

/** Decoded frames and samples of a file, hashed; muxers stamp the time, pixels don't change. */
function fingerprint(file, name) {
  const frames = execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      file,
      "-map",
      "0",
      // PNG is lossless: hash its pixels as RGBA, whichever color type the encoder wrote.
      ...(/\.png$/i.test(name) ? ["-pix_fmt", "rgba"] : []),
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
  return (
    path.extname(name).toLowerCase() +
    " " +
    createHash("sha256").update(body).digest("hex").slice(0, 16)
  );
}

const KEYS = {
  "]": { key: "]", code: "BracketRight", windowsVirtualKeyCode: 221, text: "]" },
  f: { key: "f", code: "KeyF", windowsVirtualKeyCode: 70, text: "f" },
  r: { key: "r", code: "KeyR", windowsVirtualKeyCode: 82, text: "r" },
  o: { key: "o", code: "KeyO", windowsVirtualKeyCode: 79, text: "o" },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
};

// ---------------------------------------------------------------------------
// One run: a control (no cancel) or a case

async function runOne(env, { flowId, c, control }) {
  const { browser, origin, scratch } = env;
  const flow = FLOWS[flowId];
  const runId = (c?.id ?? "control/" + flowId).replace(/[^a-z0-9]+/gi, "-");
  const cleanup = [];
  const state = {
    sessions: new Map(),
    downloads: [],
    choosers: 0,
    lastChooser: null,
    checkpoint: null,
    armed: null,
    pausedOnce: new Set(),
  };
  const { browserContextId } = await browser.send("Target.createBrowserContext", {
    disposeOnDetach: true,
  });
  cleanup.push(() =>
    browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {}),
  );
  const downloadDir = path.join(scratch, "downloads", runId);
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
  state.sessions.set(sessionId, "page");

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
        return await browser.send("Fetch.continueRequest", { requestId: params.requestId }, sid);
      }
      if (method === "Page.fileChooserOpened") {
        state.choosers++;
        state.lastChooser = params;
      }
      if (
        method === "Runtime.consoleAPICalled" &&
        params.args?.[0]?.value === "__xc_checkpoint__" &&
        state.checkpoint === null
      )
        state.checkpoint = {
          hook: params.args[1]?.value,
          scope: params.args[2]?.value,
          at: Date.now(),
        };
      if (method === "Debugger.paused" && state.pausedOnce.has(sid) === false) {
        state.pausedOnce.add(sid);
        const frame = params.callFrames?.[0]?.callFrameId;
        const install =
          hookScript({ scope: "worker", noOffscreen: false }) +
          (state.armed !== null ? "self.__xc?.arm(" + JSON.stringify(state.armed) + ");" : "");
        if (frame !== undefined)
          await browser
            .send("Debugger.evaluateOnCallFrame", { callFrameId: frame, expression: install }, sid)
            .catch(() => {});
        else await browser.send("Runtime.evaluate", { expression: install }, sid).catch(() => {});
        await browser
          .send(
            "Debugger.removeInstrumentationBreakpoint",
            { instrumentation: "beforeScriptExecution" },
            sid,
          )
          .catch(() => {});
        await browser.send("Debugger.resume", {}, sid).catch(() => {});
        await browser.send("Debugger.disable", {}, sid).catch(() => {});
        return;
      }
      if (method === "Target.attachedToTarget") {
        const child = params.sessionId;
        const type = params.targetInfo.type;
        state.sessions.set(child, type);
        const calls = [];
        if (type === "worker" || type === "shared_worker") {
          calls.push(browser.send("Runtime.enable", {}, child));
          calls.push(browser.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, child));
          calls.push(browser.send("Debugger.enable", {}, child));
          calls.push(
            browser.send(
              "Debugger.setInstrumentationBreakpoint",
              { instrumentation: "beforeScriptExecution" },
              child,
            ),
          );
        }
        calls.push(browser.send("Runtime.runIfWaitingForDebugger", {}, child));
        await withTimeout(Promise.allSettled(calls), 5_000, "worker attach").catch(() => {});
      }
      if (method === "Target.detachedFromTarget" && params.sessionId)
        state.sessions.delete(params.sessionId);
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
  /** Runs expression in the page and every live worker. */
  const everywhere = async (expression) => {
    const out = [];
    for (const [sid] of state.sessions) {
      const result = await withTimeout(
        browser.send("Runtime.evaluate", { expression, returnByValue: true }, sid),
        2_000,
        "evaluate",
      ).catch(() => null);
      if (result?.result?.value !== undefined) out.push(result.result.value);
    }
    return out;
  };
  const arm = async (spec) => {
    state.armed = spec;
    state.checkpoint = null;
    await everywhere("self.__xc?.arm(" + JSON.stringify(spec) + ")");
  };
  const release = () => everywhere("self.__xc?.release()");
  const reports = async () =>
    (await everywhere("self.__xc ? self.__xc.report() : undefined")).map((r) => JSON.parse(r));
  const counts = async () => {
    const total = {};
    for (const r of await reports()) {
      for (const [hook, n] of Object.entries(r.counts)) {
        total[hook] = (total[hook] ?? 0) + n;
        total[r.scope + ":" + hook] = (total[r.scope + ":" + hook] ?? 0) + n;
      }
    }
    return total;
  };
  const clips = async () => (await reports()).flatMap((r) => r.clips);
  const press = async (name) => {
    const { text, ...up } = KEYS[name];
    await send("Input.dispatchKeyEvent", { type: "keyDown", ...up, ...(text ? { text } : {}) });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...up });
  };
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
  /** Everything written so far: downloads begun and images on the clipboard. */
  const written = async () => state.downloads.length + (await clips()).length;
  const outputs = async () => [
    ...validDownloads().map((d) => fingerprint(path.join(downloadDir, d.guid), d.name)),
    ...(await clips()).map((x) => x.print),
  ];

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
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: hookScript({ scope: "page", noOffscreen: flow.noOffscreen === true }),
    });
    await send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });
    await send("Page.navigate", { url: origin + "/" });
    if (!(await waitFor(() => bench("home()").catch(() => false), 20_000)))
      throw new Error("setup: Home never loaded");

    // Open the fixture.
    const choosers = state.choosers;
    await click(
      "document.querySelector('button[aria-label=\"Choose file\"]')",
      "Choose file button",
    );
    if (!(await waitFor(async () => state.choosers > choosers, 5_000)))
      throw new Error("setup: no file chooser opened");
    await send("DOM.setFileInputFiles", {
      files: [path.join(fixtureDir, flow.file)],
      backendNodeId: state.lastChooser.backendNodeId,
    });
    if (!(await waitFor(() => bench("ready()"), 30_000)))
      throw new Error("setup: editor never became ready");
    await sleep(500);

    // Edit.
    if (flow.edits === "image") {
      await press("]");
      await sleep(200);
      await press("f");
    } else if (flow.edits === "rotate") {
      await press("r");
    } else if (flow.edits === "trim") {
      const target = 1.5;
      for (let i = 0; i < 200; i++) {
        const t = await bench("time()");
        if (t !== null && t >= target - 1 / 60) break;
        await press("ArrowRight");
        await sleep(60);
      }
      await sleep(400);
      const t = await bench("time()");
      if (t === null || Math.abs(t - target) > 1 / 60)
        throw new Error("setup: playhead at " + t + " s, not " + target + " s");
      await press("o");
    }
    await sleep(IDLE_MS);
    if (!(await waitFor(() => bench("ready()"), 10_000)))
      throw new Error("setup: editor not ready after the edits");

    const isVideo = flow.file.endsWith(".mp4");
    const trigger = async () => {
      if (flow.action === "copy") {
        if (!isVideo) return click(byText("button", /^Copy image$/), "Copy button");
        await click(
          "document.querySelector('button[aria-label=\"Export format\"]')",
          "Export format menu",
        );
        await sleep(300);
        return click(byText("[role=menuitem]", /^Copy frame/), "Copy frame item");
      }
      await click(
        "document.querySelector('button[aria-label=\"Export format\"]')",
        "Export format menu",
      );
      await sleep(300);
      if (isVideo) {
        await click(
          byText("[role=menuitemradio], [role=menuitem]", flow.format),
          "format " + flow.format,
        );
        await sleep(300);
        return click("window.__bench.exportButton()", "Export button");
      }
      const item = new RegExp("^Export .*" + flow.format.source, "i");
      return click(byText("[role=menuitem], [role=menuitemradio]", item), "Export " + flow.format);
    };

    // A control: export once, uncancelled.
    if (control) {
      await arm({ hook: "none" });
      const started = Date.now();
      await trigger();
      const done = await waitFor(async () => (await outputs()).length > 0, DONE_MS);
      const ms = Date.now() - started;
      await sleep(500);
      const prints = await outputs();
      const seen = await counts();
      if (!done)
        return { status: "fail", detail: "control export never finished", ms, counts: seen };
      if (prints.length !== 1)
        return {
          status: "fail",
          detail: "control wrote " + prints.length + " outputs",
          ms,
          counts: seen,
        };
      for (const [key, want] of Object.entries(flow.expect)) {
        const n = seen[key] ?? 0;
        if (want === ">0" ? n === 0 : n !== want)
          return {
            status: "fail",
            detail: "wrong path: " + key + " = " + n + ", want " + want,
            ms,
            counts: seen,
          };
      }
      return {
        status: "pass",
        detail: "exported " + prints[0] + " in " + ms + " ms",
        ms,
        counts: seen,
        print: prints[0],
      };
    }

    // A case: stop at the checkpoint, cancel, and go on editing.
    const ref = env.controls[flowId];
    const total = ref.counts[c.scope === "any" ? c.hook : c.scope + ":" + c.hook] ?? 0;
    const nth = c.at === 0 ? 1 : Math.max(1, Math.round(c.at * total));
    const where = "checkpoint " + c.hook + " #" + nth;
    await arm({ hook: c.hook, nth, scope: c.scope });
    await trigger();
    if (
      !(await waitFor(
        async () => state.checkpoint !== null || (await written()) > 0,
        CHECKPOINT_MS,
      ))
    )
      return { status: "fail", detail: where + " never reached" };
    if (state.checkpoint === null)
      return { status: "fail", detail: "export wrote its output before the " + where };
    await sleep(HOLD_PROBE_MS);
    if ((await written()) > 0)
      return { status: "fail", detail: "export not held at the " + where + "; it wrote anyway" };

    if (c.cancel === "escape") await press("Escape");
    else {
      if (!(await waitFor(() => bench("hasCancel()"), CANCEL_CONTROL_MS)))
        return { status: "fail", detail: "no Cancel control on screen at the " + where };
      await click("window.__bench.cancelControl()", "Cancel control");
    }
    const cancelledAt = Date.now();
    if (!(await waitFor(() => bench("editing()"), BACK_TO_EDITING_MS))) {
      const loading = await bench("loading()").catch(() => []);
      const cancelLeft = await bench("hasCancel()").catch(() => false);
      return {
        status: "fail",
        detail:
          "still exporting " +
          BACK_TO_EDITING_MS / 1000 +
          " s after the " +
          c.cancel +
          " cancel at the " +
          where +
          (loading.length ? ": " + loading.join(" | ") : "") +
          (cancelLeft ? " (Cancel control still shown)" : ""),
      };
    }
    const backMs = Date.now() - cancelledAt;

    if (c.variant === "reexport") await trigger();
    await sleep(300);
    await release();
    await sleep(WORK_SETTLE_MS);
    const settled = await counts();
    await sleep(Math.max(MIN_LATE_MS, Math.round(ref.ms * 1.5) + 1_500));
    const failures = (await bench("messages()")).filter((m) => FAILURE.test(m));
    if (failures.length > 0)
      return {
        status: "fail",
        detail: "failure message after the cancel: " + JSON.stringify(failures[0].slice(0, 120)),
      };

    if (c.variant === "reexport") {
      const prints = await outputs();
      if (state.downloads.length !== 1 || prints.length !== 1)
        return {
          status: "fail",
          detail: "export after the cancel wrote " + state.downloads.length + " downloads",
        };
      if (prints[0] !== ref.print)
        return {
          status: "fail",
          detail: "export after the cancel differs: " + prints[0] + " vs " + ref.print,
        };
      return {
        status: "pass",
        detail: "back to editing in " + backMs + " ms; one export after it, same output",
      };
    }

    if ((await written()) > 0)
      return {
        status: "fail",
        detail:
          "late output after the cancel (" +
          state.downloads.length +
          " downloads, " +
          (await clips()).length +
          " clipboard writes)",
      };
    const after = await counts();
    const kept = Object.keys(after).filter(
      (k) => !k.includes(":") && (after[k] ?? 0) !== (settled[k] ?? 0),
    );
    if (kept.length > 0)
      return {
        status: "fail",
        detail:
          "export kept working after the cancel: " +
          kept.map((k) => k + " " + (settled[k] ?? 0) + "->" + after[k]).join(", "),
      };

    // The next export or copy.
    await arm({ hook: "none" });
    if (!(await waitFor(() => bench("editing()"), 10_000)))
      return { status: "fail", detail: "editor not ready for the next export" };
    await trigger();
    if (!(await waitFor(async () => (await outputs()).length > 0, DONE_MS)))
      return { status: "fail", detail: "the next export never finished" };
    await sleep(500);
    const prints = await outputs();
    if (prints.length !== 1)
      return { status: "fail", detail: "the next export wrote " + prints.length + " outputs" };
    if (prints[0] !== ref.print)
      return {
        status: "fail",
        detail: "edits lost: next export " + prints[0] + " vs uncancelled " + ref.print,
      };
    return { status: "pass", detail: "back to editing in " + backMs + " ms; next export matches" };
  } finally {
    await release().catch(() => {});
    for (const fn of cleanup.toReversed()) await fn();
  }
}

// ---------------------------------------------------------------------------

const arg = (name) =>
  process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null;

async function main() {
  const only = arg("--only") === null ? null : new RegExp(arg("--only"));
  const jsonOut = arg("--json");
  const withHoldout = !process.argv.includes("--no-holdout");
  const chromePath = findChrome();
  if (chromePath === null)
    throw new Error(
      "No Chromium found. Set CHROME_PATH or install Playwright's " + PINNED_BUILD + ".",
    );

  const blindReasons = [];
  for (const [list, expected, name] of [
    [CASES, EXPECTED_CASES, "case"],
    [HOLDOUT, EXPECTED_HOLDOUT, "holdout"],
  ]) {
    const ids = new Set(list.map((c) => c.id));
    if (list.length !== expected || ids.size !== expected)
      blindReasons.push(
        name + " list has " + list.length + " entries (" + ids.size + " unique), want " + expected,
      );
    for (const c of list)
      if (!FLOWS[c.flow]) blindReasons.push("unknown flow " + c.flow + " in " + c.id);
  }
  for (const [name, sha] of Object.entries(FIXTURES)) {
    const file = path.join(fixtureDir, name);
    const got = existsSync(file)
      ? createHash("sha256").update(readFileSync(file)).digest("hex")
      : "missing";
    if (got !== sha) blindReasons.push("fixture " + name + " changed (" + got.slice(0, 12) + ")");
  }

  const scratch = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), "export-cancel-"));
  const cleanup = [() => rmSync(scratch, { recursive: true, force: true })];
  process.on("exit", () => cleanup.toReversed().forEach((fn) => fn()));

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
  const env = { browser, origin, scratch, controls: {} };

  const pool = async (jobs) => {
    const rows = Array.from({ length: jobs.length });
    let next = 0;
    await Promise.all(
      Array.from({ length: CONCURRENCY }, async () => {
        while (next < jobs.length) {
          const i = next++;
          const job = jobs[i];
          const started = Date.now();
          let row;
          try {
            row = await withTimeout(runOne(env, job), CASE_TIMEOUT_MS, job.id);
          } catch (cause) {
            row = {
              status: "fail",
              detail: cause instanceof Error ? cause.message.split("\n")[0] : String(cause),
            };
          }
          rows[i] = { id: job.id, ...row, wall: Date.now() - started };
          console.warn(
            (row.status === "pass" ? "pass  " : "FAIL  ") + job.id + "  [" + row.detail + "]",
          );
        }
      }),
    );
    return rows;
  };

  const selected = CASES.filter((c) => only === null || only.test(c.id));
  const held = withHoldout ? HOLDOUT.filter((c) => only === null || only.test(c.id)) : [];
  const flowIds = [...new Set([...selected, ...held].map((c) => c.flow))];
  const controlRows = await pool(
    flowIds.map((flowId) => ({ id: "control/" + flowId, flowId, control: true })),
  );
  for (const row of controlRows) {
    if (row.status !== "pass") blindReasons.push(row.id + ": " + row.detail);
    else env.controls[row.id.slice("control/".length)] = row;
  }
  for (const c of [...selected, ...held]) {
    const ref = env.controls[c.flow];
    if (ref === undefined) continue;
    const key = c.scope === "any" ? c.hook : c.scope + ":" + c.hook;
    if ((ref.counts[key] ?? 0) === 0) blindReasons.push(c.id + ": the control never called " + key);
  }

  // Parity: the uncancelled exports must still write what main wrote.
  const parityFile = path.join(here, "export-cancel.parity.json");
  const prints = Object.fromEntries(controlRows.filter((r) => r.print).map((r) => [r.id, r.print]));
  if (process.argv.includes("--write-parity")) {
    writeFileSync(
      parityFile,
      JSON.stringify({ browser: browserVersion, outputs: prints }, null, 2) + "\n",
    );
  } else {
    const baseline = existsSync(parityFile) ? JSON.parse(readFileSync(parityFile, "utf8")) : null;
    if (baseline === null) blindReasons.push("no parity baseline at " + parityFile);
    else {
      if (baseline.browser !== browserVersion)
        blindReasons.push("browser " + browserVersion + ", parity recorded on " + baseline.browser);
      for (const [id, print] of Object.entries(prints))
        if (baseline.outputs[id] !== print)
          blindReasons.push(
            "parity " + id + ": " + print + " (baseline " + baseline.outputs[id] + ")",
          );
    }
  }

  const blind = blindReasons.length > 0;
  const rows = blind ? [] : await pool(selected.map((c) => ({ id: c.id, flowId: c.flow, c })));
  const holdoutRows = blind ? [] : await pool(held.map((c) => ({ id: c.id, flowId: c.flow, c })));
  const failing = rows.filter((r) => r.status !== "pass").length + (CASES.length - rows.length);
  const holdoutPassed = holdoutRows.filter((r) => r.status === "pass").length;
  const summary = {
    browser: browserVersion,
    cases: CASES.length,
    selected: selected.length,
    failing,
    holdout: withHoldout
      ? { passed: holdoutPassed, total: HOLDOUT.length, rows: holdoutRows }
      : null,
    blind: blindReasons,
    controls: controlRows,
    rows,
  };
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(summary, null, 2));
  if (blind) {
    console.warn("\nThe bench can't see a working app: " + blindReasons.join("; "));
    process.stdout.write("FAILING " + CASES.length + " (BLIND)\n");
    return 2;
  }
  console.warn(
    "\n" +
      browserVersion +
      ": " +
      rows.length +
      " of " +
      CASES.length +
      " cases run, " +
      failing +
      " failing",
  );
  process.stdout.write(
    "FAILING " + failing + (rows.length < CASES.length ? " (PARTIAL)" : "") + "\n",
  );
  if (withHoldout)
    process.stdout.write(
      "HOLDOUT " +
        holdoutPassed +
        "/" +
        HOLDOUT.length +
        (held.length < HOLDOUT.length ? " (PARTIAL)" : "") +
        "\n",
    );
  return 0;
}

withTimeout(main(), TOTAL_TIMEOUT_MS, "Bench").then(
  (code) => process.exit(code),
  (cause) => {
    console.error(cause instanceof Error ? cause.stack : cause);
    process.exit(2);
  },
);
