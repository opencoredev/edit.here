#!/usr/bin/env node
/**
 * Big-media bench: phone-sized photos open, edit and export at full size in a phone-class browser
 * without crashing it, also with full-size photos layered on top.
 *
 *   node apps/web/bench/big-media.mjs [--set main|holdout] [--only <regex>] [--json out.json]
 *                                     [--dist <dir>] [--jobs <n>] [--plant] [--write-ref]
 *
 * Fixtures: bench/fixtures/generated/big/, built by make-big-fixtures.mjs (sha256 frozen below).
 *
 * Each case runs in its own headless Chromium, emulating a phone: a 390x844 viewport at 3x, touch,
 * an iPhone user agent, navigator.deviceMemory 4, and Safari's encoders (no WebP: a WebP request
 * gets PNG, so the app offers PNG and JPEG). A shim runs in the page and in every worker before
 * any app code and enforces iOS Safari's canvas limits:
 *
 *   area    a canvas whose context is used (or that is resized after) above 16,777,216 px
 *           throws, as Safari refuses it;
 *   memory  live canvas backing stores plus live ImageBitmaps (width x height x 4 bytes each,
 *           counted until the canvas is set to 0x0 or collected, or the bitmap is closed,
 *           transferred to another scope or collected) above 300 MB in any scope throws; the
 *           bench also sums every scope's live bytes and records the tab-wide peak.
 *
 * Export memory is what an export adds: the tab-wide live bytes once the export starts, less the
 * editor's own just before it (the baseline). Until the export starts, the tab-wide sum must stay
 * under 300 MB; once it does, the export may add up to 300 MB, and the case's tab-wide peak must
 * not exceed main's on the same case (recorded with the references).
 *
 * A violation fails the case even when the app catches the error (a reduced-scale retry does not
 * pass). The OOM proxy: the summed resident memory of Chromium's renderer and GPU processes,
 * sampled every 100 ms, must stay under 1536 MB.
 *
 * A case passes when, with no violation, within the memory gates and the RSS cap, within the
 * case timeout and without a failure message: the editor opens the file (open), or the export
 * or copy of the frozen edits writes exactly one file (export, copy) whose dimensions equal the
 * frozen reference exactly and whose decoded pixels match it (PSNR over a 256 px thumbnail and
 * nine 64 px full-resolution patches). The edits are written into the stored project, then the
 * editor reopens it, so every run edits the same way. A layer case also stores extra pictures
 * with the project: some drawn as image layers, one kept but not drawn (as an undone layer is).
 *
 * References (big-media.ref.json and bench/fixtures/big-media-ref/) are the outputs of main
 * 49ba780 under the same emulation with the limits off, and main's tab-wide peaks, written with
 * --write-ref. Main has no phone-only code, so its outputs here are its desktop outputs.
 *
 * Score: SCORE <failing + peak MB / 100>, where failing counts the set's failing cases (a case not
 * run counts as failing) and peak MB is the largest tab-wide canvas peak among them. The holdout
 * set (--set holdout) prints its own SCORE and HOLDOUT <passed>/<total>. If a fixture, a reference
 * or the browser differs from the frozen ones, the bench prints SCORE 999 and exits 2.
 *
 * --plant runs every case with tiny limits (1 MP, 8 MB, 64 MB RSS): every case must fail, or the
 * bench cannot see that kind of failure and exits 2.
 *
 * Chromium: CHROME_PATH, else Playwright's chrome-headless-shell build 1255. Needs ffmpeg.
 */
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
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
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { BIG_FIXTURE_DIR } from "./make-big-fixtures.mjs";
import { resolveServedPath, servedFileInside } from "./serve-path.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const webRoot = path.resolve(here, "..");
const refDir = path.join(here, "fixtures", "big-media-ref");
const refFile = path.join(here, "big-media.ref.json");

const PINNED_BUILD = "chromium_headless_shell-1255";
const CASE_TIMEOUT_MS = 300_000;
const OPEN_MS = 120_000;
const EXPORT_MS = 240_000;
const TOTAL_TIMEOUT_MS = 60 * 60_000;
const MB = 1024 * 1024;

/** Phone limits; --plant shrinks them so every case must fail. */
const LIMITS = {
  phone: { area: 16_777_216, bytes: 300 * MB, added: 300 * MB, rss: 1536 * MB },
  plant: { area: 1_000_000, bytes: 8 * MB, added: 8 * MB, rss: 64 * MB },
  ref: { area: Infinity, bytes: Infinity, added: Infinity, rss: Infinity },
};

// ---------------------------------------------------------------------------
// Frozen expectations

const FIXTURES = {
  "p12.jpg": "2e4e4e59947636c02c4b1cf70648ab2add76b1da07666892f4d5a8f4720cb4c6",
  "p24.jpg": "6810046b7c1d797f117a1bf61269c457413ca760a274551a674a22aada93602e",
  "p48.jpg": "e7defb442144ea9317060973b68a81fffcdf5cd955c29987190eec5cf059fb51",
  "p100.jpg": "ffa0182deacdc52c5569acc096f727943230e96c9077568784bc2117691c1e0c",
  "h64.jpg": "9f33377e23e29349c5c2bc98d35eddf582f08e38122b215c8a6c0ef12f5332d4",
  "htall.png": "2788a04bc9deb139fedb25ba9efce12892c28ef40e8975607f4c7c0c5b1dac7f",
};

/** The edits each case writes into the stored project before it exports (a state => state body). */
const EDITS = {
  image:
    "({ ...s, tool: 'select', crop: { x: 0.04, y: 0.05, width: 0.9, height: 0.88 }, rotation: 90, flipX: false," +
    " redactions: [" +
    "{ id: 'bm-r1', rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.15 }, style: 'pixelate', intensity: 0.6 }," +
    "{ id: 'bm-r2', rect: { x: 0.55, y: 0.6, width: 0.25, height: 0.2 }, style: 'blur', intensity: 0.7 }," +
    "{ id: 'bm-r3', rect: { x: 0.4, y: 0.3, width: 0.1, height: 0.08 }, style: 'blackout', intensity: 0.5 }]," +
    " selectedRedactionId: null, annotations: [" +
    "{ id: 'bm-a1', kind: 'rectangle', color: '#ff3b30', size: 0.004, rect: { x: 0.3, y: 0.5, width: 0.3, height: 0.2 } }," +
    "{ id: 'bm-a2', kind: 'arrow', color: '#ffcc00', size: 0.006, from: { x: 0.8, y: 0.15 }, to: { x: 0.6, y: 0.4 } }," +
    "{ id: 'bm-a3', kind: 'pen', color: '#34c759', size: 0.005, points: [{ x: 0.2, y: 0.8 }, { x: 0.3, y: 0.75 }, { x: 0.4, y: 0.82 }, { x: 0.5, y: 0.7 }] }," +
    "{ id: 'bm-a4', kind: 'text', color: '#ffffff', size: 0.03, at: { x: 0.12, y: 0.4 }, text: 'edit.here 8K' }]," +
    " selectedAnnotationId: null, transparent: false," +
    " frame: { ...s.frame, enabled: true, preset: 'dusk', padding: 96, radius: 48, shadow: true } })",
  screen:
    "({ ...s, tool: 'select', redactions: [" +
    "{ id: 'bm-r1', rect: { x: 0.1, y: 0.45, width: 0.8, height: 0.05 }, style: 'pixelate', intensity: 0.6 }]," +
    " selectedRedactionId: null, annotations: [" +
    "{ id: 'bm-a1', kind: 'rectangle', color: '#ff3b30', size: 0.01, rect: { x: 0.2, y: 0.7, width: 0.6, height: 0.05 } }]," +
    " selectedAnnotationId: null, frame: { ...s.frame, enabled: true, preset: 'mist', padding: 64, radius: 32, shadow: true } })",
};

/** An image layer annotation drawing extra picture `assetId` (natural size w x h) over `rect`. */
const layer = (id, assetId, w, h, rect) =>
  "{ id: '" +
  id +
  "', kind: 'image', assetId: '" +
  assetId +
  "', naturalWidth: " +
  w +
  ", naturalHeight: " +
  h +
  ", radius: 24, rect: " +
  JSON.stringify(rect).replace(/"/g, "") +
  " }";

/** p48.jpg is stored 8064x6048 with EXIF orientation 6, so it shows 6048x8064. */
const P48 = [6048, 8064];
const P100 = [11552, 8664];

/**
 * Layer edits: the base edited lightly, two full-size photos drawn over it, a stroke on top;
 * onP12Blur instead blurs the whole base under them.
 * `extras` are the pictures stored with the project; the last one of each set is never drawn.
 */
const LAYER_EDITS = {
  onP48: {
    body:
      "({ ...s, tool: 'select', annotations: [" +
      layer("bm-l1", "bm-x1", ...P48, { x: 0.04, y: 0.03, width: 0.9, height: 0.9 }) +
      "," +
      layer("bm-l2", "bm-x2", ...P48, { x: 0.3, y: 0.35, width: 0.65, height: 0.62 }) +
      "," +
      "{ id: 'bm-a1', kind: 'rectangle', color: '#ff3b30', size: 0.004, rect: { x: 0.3, y: 0.5, width: 0.3, height: 0.2 } }]," +
      " selectedAnnotationId: null, transparent: false," +
      " frame: { ...s.frame, enabled: true, preset: 'dusk', padding: 96, radius: 48, shadow: true } })",
    extras: { "bm-x1": "p48.jpg", "bm-x2": "p48.jpg", "bm-x3": "p100.jpg" },
  },
  onP12: {
    body:
      "({ ...s, tool: 'select', annotations: [" +
      layer("bm-l1", "bm-x1", ...P48, { x: 0.05, y: 0.05, width: 0.5, height: 0.89 }) +
      "," +
      layer("bm-l2", "bm-x2", ...P48, { x: 0.5, y: 0.1, width: 0.45, height: 0.8 }) +
      "," +
      "{ id: 'bm-a1', kind: 'arrow', color: '#ffcc00', size: 0.006, from: { x: 0.8, y: 0.15 }, to: { x: 0.6, y: 0.4 } }]," +
      " selectedAnnotationId: null, transparent: false })",
    extras: { "bm-x1": "p48.jpg", "bm-x2": "p48.jpg", "bm-x3": "p48.jpg" },
  },
  onP12Blur: {
    body:
      "({ ...s, tool: 'select', redactions: [" +
      "{ id: 'bm-r1', rect: { x: 0, y: 0, width: 1, height: 1 }, style: 'blur', intensity: 0.7 }]," +
      " selectedRedactionId: null, annotations: [" +
      layer("bm-l1", "bm-x1", ...P48, { x: 0.05, y: 0.05, width: 0.5, height: 0.89 }) +
      "," +
      layer("bm-l2", "bm-x2", ...P48, { x: 0.5, y: 0.1, width: 0.45, height: 0.8 }) +
      "]," +
      " selectedAnnotationId: null, transparent: false })",
    extras: { "bm-x1": "p48.jpg", "bm-x2": "p48.jpg", "bm-x3": "p48.jpg" },
  },
  onH64: {
    body:
      "({ ...s, tool: 'select', rotation: 90, annotations: [" +
      layer("bm-l1", "bm-x1", ...P100, { x: 0.1, y: 0.05, width: 0.85, height: 0.85 }) +
      "," +
      layer("bm-l2", "bm-x2", ...P48, { x: 0.02, y: 0.4, width: 0.3, height: 0.55 }) +
      "]," +
      " selectedAnnotationId: null, transparent: false," +
      " frame: { ...s.frame, enabled: true, preset: 'mist', padding: 64, radius: 32, shadow: true } })",
    extras: { "bm-x1": "p100.jpg", "bm-x2": "p48.jpg", "bm-x3": "p48.jpg" },
  },
};

/**
 * The frozen case list.};

/**
 * The frozen case list. action: open (the editor opens the file), export (format) or copy.
 * psnr: the least decoded-pixel match to the reference's samples, in dB.
 * full: the least match of the whole decoded output to main's whole output, in dB. A result of at
 * most 12 MP is encoded as main encodes it and differs only in reading layers at about the size
 * they are drawn, so it is held to 40 dB over every pixel.
 * strips: the rows per output strip of such a result (strip-export's STRIP_PIXELS / 4 / width
 * with layers). A seam is a line or band along a strip edge that main's output lacks. Around each
 * strip edge, for every row within SEAM_REACH (16) rows of it and in every SEAM_WINDOW
 * (64) px wide stretch of columns, neither the step nor the mean level may differ from main's by
 * more than SEAM_LIMIT levels beyond what any stretch as busy (main's own steps there) at least
 * SEAM_FAR (40) rows from every edge differs. Reading layers at about the size they are drawn
 * softens sharp edges in a layer a little wherever they lie, which this allows. So a row painted twice, left out or tinted there,
 * or a band up to 16 rows tall, across the whole width or only 64 px of it, on the edge or off it,
 * fails though it barely moves the whole-image PSNR. Each such case also plants six 500 px wide
 * controls on its own output (a 1 px line, a 4 px band and a 16 px band, on an edge and offset
 * from one), each in turn at every 500 columns across the width and at the busiest stretch,
 * and each must fail wherever it is drawn.
 */
const CASES = [];
for (const name of ["p12", "p24", "p48", "p100"]) {
  CASES.push(
    { id: name + "/open", set: "main", file: name + ".jpg", action: "open" },
    {
      id: name + "/export-png",
      set: "main",
      file: name + ".jpg",
      edits: "image",
      action: "export",
      format: "png",
      psnr: 40,
    },
    {
      id: name + "/export-jpeg",
      set: "main",
      file: name + ".jpg",
      edits: "image",
      action: "export",
      format: "jpeg",
      psnr: 30,
    },
    {
      id: name + "/copy",
      set: "main",
      file: name + ".jpg",
      edits: "image",
      action: "copy",
      format: "png",
      psnr: 40,
    },
  );
}
CASES.push(
  {
    id: "p48/layers-png",
    set: "main",
    file: "p48.jpg",
    edits: "onP48",
    action: "export",
    format: "png",
    psnr: 40,
  },
  {
    id: "p48/layers-copy",
    set: "main",
    file: "p48.jpg",
    edits: "onP48",
    action: "copy",
    format: "png",
    psnr: 40,
  },
  {
    id: "p12/layers-jpeg",
    set: "main",
    file: "p12.jpg",
    edits: "onP12",
    action: "export",
    format: "jpeg",
    psnr: 30,
    full: 40,
    strips: 524,
  },
  {
    id: "p12/layers-blur-jpeg",
    set: "main",
    file: "p12.jpg",
    edits: "onP12Blur",
    action: "export",
    format: "jpeg",
    psnr: 30,
    full: 40,
    strips: 524,
  },
  {
    id: "h64/layers-png",
    set: "holdout",
    file: "h64.jpg",
    edits: "onH64",
    action: "export",
    format: "png",
    psnr: 40,
  },
  {
    id: "h64/export-png",
    set: "holdout",
    file: "h64.jpg",
    edits: "image",
    action: "export",
    format: "png",
    psnr: 40,
  },
  {
    id: "h64/export-jpeg",
    set: "holdout",
    file: "h64.jpg",
    edits: "image",
    action: "export",
    format: "jpeg",
    psnr: 30,
  },
  {
    id: "htall/export-png",
    set: "holdout",
    file: "htall.png",
    edits: "screen",
    action: "export",
    format: "png",
    psnr: 40,
  },
  {
    id: "htall/copy",
    set: "holdout",
    file: "htall.png",
    edits: "screen",
    action: "copy",
    format: "png",
    psnr: 40,
  },
);
const EXPECTED = { main: 20, holdout: 5 };

const FAILURE =
  /fail|error|went wrong|couldn['’]?t|could not|can['’]?t|cannot|unable|problem|crash|too (large|big)/i;

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1";

// ---------------------------------------------------------------------------
// The phone shim, run before any page or worker script

function shimScript(options) {
  return "(" + installShim.toString() + ")(" + JSON.stringify(options) + ");";
}

/* eslint-disable */
function installShim({ scope, area, bytes: budget }) {
  const g = self;
  if (g.__bm) return;
  const cap = area === null ? Infinity : area;
  const limit = budget === null ? Infinity : budget;
  const s = { scope, live: 0, peak: 0, violations: [], clips: [] };
  g.__bm = s;
  const collect = typeof g.gc === "function" ? g.gc : null;
  const mb = (n) => (n / 1048576).toFixed(1) + " MB";

  // Navigator: a 4 GB phone.
  try {
    const proto = Object.getPrototypeOf(g.navigator);
    Object.defineProperty(proto, "deviceMemory", { configurable: true, get: () => 4 });
  } catch {}

  // Surfaces: canvases with a context, and image bitmaps.
  const known = new WeakMap();
  const refs = new Set();
  const sizeOf = (o) => {
    try {
      return Math.max(0, o.width | 0) * Math.max(0, o.height | 0) * 4;
    } catch {
      return 0;
    }
  };
  const total = () => {
    let t = 0;
    for (const r of refs) {
      const o = r.deref();
      if (o === undefined) refs.delete(r);
      else t += sizeOf(o);
    }
    return t;
  };
  const violation = (kind, text) => {
    s.violations.push(kind + ": " + text);
    console.debug("__bm_violation__", scope, kind + ": " + text);
  };
  const account = (what, big) => {
    if (big && collect !== null) collect();
    const t = total();
    s.live = t;
    if (t > s.peak) s.peak = t;
    console.debug("__bm_live__", scope, t);
    if (t > limit) {
      violation("memory", what + " brings " + scope + " canvas memory to " + mb(t));
      throw new RangeError("Total canvas memory use exceeds the maximum limit");
    }
  };
  const track = (o, what) => {
    if (o === null || typeof o !== "object" || known.has(o)) return;
    known.set(o, true);
    refs.add(new WeakRef(o));
    account(what, sizeOf(o) >= 4194304);
  };
  const checkArea = (o, what) => {
    const w = o.width | 0;
    const h = o.height | 0;
    if (w * h > cap) {
      violation("area", what + " " + w + "x" + h + " = " + w * h + " px");
      throw new RangeError("Canvas area exceeds the maximum limit (width * height > " + cap + ")");
    }
  };

  const canvasTypes = [g.HTMLCanvasElement, g.OffscreenCanvas].filter(Boolean);
  for (const C of canvasTypes) {
    const P = C.prototype;
    const kind = C === g.OffscreenCanvas ? "OffscreenCanvas" : "canvas";
    const realGetContext = P.getContext;
    P.getContext = function (...args) {
      checkArea(this, kind);
      const ctx = realGetContext.apply(this, args);
      if (ctx !== null) track(this, kind + " context");
      return ctx;
    };
    for (const prop of ["width", "height"]) {
      const d = Object.getOwnPropertyDescriptor(P, prop);
      if (!d || !d.set) continue;
      Object.defineProperty(P, prop, {
        configurable: true,
        enumerable: d.enumerable,
        get: d.get,
        set(v) {
          d.set.call(this, v);
          if (!known.has(this)) return;
          checkArea(this, kind + " resized to");
          account(kind + " resized", sizeOf(this) >= 4194304);
        },
      });
    }
  }
  if (g.HTMLCanvasElement) {
    const realSetAttribute = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      realSetAttribute.call(this, name, value);
      if (this instanceof HTMLCanvasElement && known.has(this) && /^(width|height)$/i.test(name)) {
        checkArea(this, "canvas resized to");
        account("canvas resized", sizeOf(this) >= 4194304);
      }
    };
  }
  const realBitmap = g.createImageBitmap;
  if (realBitmap) {
    g.createImageBitmap = async function (...args) {
      const bitmap = await realBitmap.apply(g, args);
      track(bitmap, "ImageBitmap");
      return bitmap;
    };
  }
  if (g.ImageBitmap) {
    const realClose = ImageBitmap.prototype.close;
    ImageBitmap.prototype.close = function () {
      realClose.call(this);
      if (known.has(this)) account("ImageBitmap closed", false);
    };
  }
  // A bitmap or canvas transferred to another scope leaves this one (it reads 0x0 here after).
  const recountAfterSend = (P) => {
    if (!P || typeof P.postMessage !== "function") return;
    const realPost = P.postMessage;
    P.postMessage = function (...args) {
      const result = realPost.apply(this, args);
      account("postMessage", false);
      return result;
    };
  };
  recountAfterSend(g.Worker?.prototype);
  recountAfterSend(g.DedicatedWorkerGlobalScope?.prototype);
  if (g.OffscreenCanvas && OffscreenCanvas.prototype.transferToImageBitmap) {
    const real = OffscreenCanvas.prototype.transferToImageBitmap;
    OffscreenCanvas.prototype.transferToImageBitmap = function () {
      const bitmap = real.call(this);
      track(bitmap, "ImageBitmap");
      return bitmap;
    };
  }
  // Surfaces that arrive in a message (a bitmap or canvas transferred from another scope).
  const scan = (value, depth) => {
    if (value === null || typeof value !== "object" || depth > 3) return;
    if (
      (g.ImageBitmap && value instanceof ImageBitmap) ||
      (g.OffscreenCanvas && value instanceof OffscreenCanvas)
    ) {
      track(value, "received " + value.constructor.name);
      return;
    }
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Blob) return;
    for (const v of Array.isArray(value) ? value : Object.values(value)) scan(v, depth + 1);
  };
  const dataGetter = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data").get;
  Object.defineProperty(MessageEvent.prototype, "data", {
    configurable: true,
    get() {
      const value = dataGetter.call(this);
      try {
        scan(value, 0);
      } catch (cause) {
        if (cause instanceof RangeError) throw cause;
      }
      return value;
    },
  });

  // Safari's encoders: no WebP (a WebP request comes back PNG).
  const png = (type) => (typeof type === "string" && /webp/i.test(type) ? "image/png" : type);
  if (g.HTMLCanvasElement) {
    const P = HTMLCanvasElement.prototype;
    const realToBlob = P.toBlob;
    P.toBlob = function (cb, type, q) {
      return realToBlob.call(this, cb, png(type), q);
    };
    const realToDataURL = P.toDataURL;
    P.toDataURL = function (type, q) {
      return realToDataURL.call(this, png(type), q);
    };
  }
  if (g.OffscreenCanvas) {
    const P = OffscreenCanvas.prototype;
    const real = P.convertToBlob;
    P.convertToBlob = function (options) {
      return real.call(this, options ? { ...options, type: png(options.type) } : options);
    };
  }

  // The clipboard: keep what the app copies, without writing the system clipboard.
  if (scope === "page" && g.navigator.clipboard) {
    const clip = g.navigator.clipboard;
    clip.write = async (items) => {
      for (const item of items)
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (/^image\//.test(type)) s.clips.push(blob);
        }
    };
  }
  s.report = () => JSON.stringify({ scope, live: s.live, peak: s.peak, violations: s.violations });
  s.clipInfo = () => s.clips.map((b) => ({ size: b.size, type: b.type }));
  s.clipChunk = async (i, start, end) => {
    const buf = new Uint8Array(await s.clips[i].slice(start, end).arrayBuffer());
    let bin = "";
    for (let k = 0; k < buf.length; k += 32768)
      bin += String.fromCharCode.apply(null, buf.subarray(k, k + 32768));
    return btoa(bin);
  };
}

/** In-page helpers the scorer evaluates. */
function pageHelpers() {
  if (window.__bench) return;
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const st = getComputedStyle(el);
    return st.visibility !== "hidden" && st.display !== "none" && Number(st.opacity) > 0.05;
  };
  const label = (el) =>
    (el.getAttribute("aria-label") || el.innerText || el.textContent || "")
      .trim()
      .replace(/\s+/g, " ");
  const exportButton = () =>
    [...document.querySelectorAll('button[aria-label^="Export "], button[aria-label="Save"]')].find(
      (b) => b.getAttribute("aria-label") !== "Export format" && visible(b),
    );
  const loading = () =>
    [...document.querySelectorAll('[role=status], [aria-busy="true"]')]
      .filter(visible)
      .map(label)
      .filter((t) =>
        /…|\.\.\.|loading|decoding|reading|exporting|rendering|encoding|copying/i.test(t),
      );
  window.__bench = {
    visible,
    label,
    exportButton,
    loading,
    ready: () => {
      const b = exportButton();
      return Boolean(b) && !b.disabled && loading().length === 0;
    },
    home: () => [...document.querySelectorAll('button[aria-label="Choose file"]')].some(visible),
    messages: () =>
      [...document.querySelectorAll("[role=alert], [role=alertdialog], [role=dialog]")]
        .filter(visible)
        .map((el) => (el.innerText || el.textContent || "").trim().replace(/\s+/g, " "))
        .filter((t) => t.length > 0),
  };
}

/** Rewrites the active stored project's state with an edit body, from a blank same-origin page. */
async function injectEdits(body, extras) {
  const id = sessionStorage.getItem("edit-here:active-project");
  if (!id) throw new Error("no active project");
  const db = await new Promise((res, rej) => {
    const r = indexedDB.open("edit-here-db");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const req = (r) =>
    new Promise(
      (res, rej) => ((r.onsuccess = () => res(r.result)), (r.onerror = () => rej(r.error))),
    );
  const p = await req(db.transaction("projects").objectStore("projects").get(id));
  if (!p) throw new Error("no stored project " + id);
  const edit = new Function("s", "return " + body);
  p.state = edit(p.state);
  const blobs = [];
  for (const [assetId, name] of Object.entries(extras)) {
    const blob = await (await fetch("/__bench-fixture/" + name)).blob();
    blobs.push([assetId, { id: assetId, name, type: "image/jpeg", blob }]);
    p.extraFileIds = [...p.extraFileIds, assetId];
    p.extraTokens = { ...p.extraTokens, [assetId]: crypto.randomUUID() };
  }
  const tx = db.transaction(["projects", "blobs"], "readwrite");
  for (const [assetId, extra] of blobs)
    tx.objectStore("blobs").put(extra, id + ":extra:" + assetId);
  tx.objectStore("projects").put(p, id);
  await new Promise((res, rej) => ((tx.oncomplete = res), (tx.onerror = () => rej(tx.error))));
  db.close();
  return JSON.stringify(p.state);
}

/** The stored state of the active project. */
async function storedState() {
  const id = sessionStorage.getItem("edit-here:active-project");
  const db = await new Promise((res, rej) => {
    const r = indexedDB.open("edit-here-db");
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const p = await new Promise((res, rej) => {
    const r = db.transaction("projects").objectStore("projects").get(id);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  db.close();
  return JSON.stringify(p?.state ?? null);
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
  socket.addEventListener("close", () => {
    for (const waiter of pending.values()) waiter.reject(new Error("browser closed"));
    pending.clear();
  });
  return {
    opened,
    send(method, params = {}, sessionId) {
      const id = nextId++;
      try {
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (cause) {
        return Promise.reject(cause);
      }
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

const waitFor = async (predicate, ms) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > end) return null;
    await sleep(150);
  }
};

const MAGIC = {
  png: (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  jpg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  jpeg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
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
    if (url.pathname === "/__bench-blank")
      return res
        .writeHead(200, { "content-type": "text/html" })
        .end("<!doctype html><title>blank</title>");
    const fixture = url.pathname.startsWith("/__bench-fixture/")
      ? url.pathname.slice("/__bench-fixture/".length)
      : null;
    if (fixture !== null) {
      if (!Object.hasOwn(FIXTURES, fixture)) return res.writeHead(404).end();
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "cache-control": "no-store",
      });
      return createReadStream(path.join(BIG_FIXTURE_DIR, fixture)).pipe(res);
    }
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

/** The child processes of `pid`, from each of its threads' children list. */
function childrenOf(pid) {
  const out = [];
  try {
    for (const task of readdirSync("/proc/" + pid + "/task"))
      for (const id of readFileSync("/proc/" + pid + "/task/" + task + "/children", "latin1").split(
        " ",
      ))
        if (id.trim() !== "") out.push(Number(id));
  } catch {}
  return out;
}

/** Resident memory of a Chromium's renderer and GPU processes, in bytes. */
function rendererRss(rootPid) {
  // Walk down from Chromium through each thread's children list: a scan of all of /proc takes
  // about 100 ms on a busy machine and would stall the harness.
  const children = new Map();
  const walk = [rootPid];
  while (walk.length > 0) {
    const pid = walk.pop();
    const kids = childrenOf(pid);
    children.set(pid, kids);
    walk.push(...kids);
  }
  let total = 0;
  const stack = [rootPid];
  while (stack.length > 0) {
    const pid = stack.pop();
    for (const child of children.get(pid) ?? []) stack.push(child);
    if (pid === rootPid) continue;
    try {
      const cmd = readFileSync("/proc/" + pid + "/cmdline", "latin1");
      if (!/--type=(renderer|gpu-process)/.test(cmd)) continue;
      const status = readFileSync("/proc/" + pid + "/status", "latin1");
      const kb = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0);
      total += kb * 1024;
    } catch {}
  }
  return total;
}

async function launchChrome(chromePath, profile) {
  const chrome = spawn(
    chromePath,
    [
      "--headless",
      "--no-sandbox",
      "--no-first-run",
      "--js-flags=--expose-gc",
      "--remote-debugging-port=0",
      "--user-data-dir=" + profile,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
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
  return { chrome, browser };
}

// ---------------------------------------------------------------------------
// Output checks

const run = promisify(execFile);

// Every ffmpeg call is asynchronous: a synchronous decode of a 100 MP output blocks the harness
// for seconds, which stalls the other cases' Chromium start-up and DevTools traffic.
async function ffmpegRaw(args) {
  const { stdout } = await run(
    "ffmpeg",
    ["-v", "error", ...args, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
    {
      maxBuffer: 512 * MB,
      encoding: "buffer",
    },
  );
  return stdout;
}

async function probe(file) {
  const { stdout: out } = await run(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height",
      "-of",
      "json",
      file,
    ],
    { encoding: "utf8" },
  );
  const s = JSON.parse(out).streams?.[0];
  if (!s) throw new Error("no image in the output");
  return { width: s.width, height: s.height };
}

const THUMB = 256;
const PATCH = 64;
const SPOTS = [0.2, 0.5, 0.8];

/** Comparison images of an output: a thumbnail and full-resolution patches. */
async function samples(file, info) {
  const out = {};
  out.thumb = await ffmpegRaw([
    "-i",
    file,
    "-frames:v",
    "1",
    "-vf",
    "scale=" + THUMB + ":" + THUMB + ":force_original_aspect_ratio=decrease:flags=area",
  ]);
  const crops = [];
  for (const fy of SPOTS)
    for (const fx of SPOTS) {
      const x = Math.max(0, Math.min(info.width - PATCH, Math.round(info.width * fx - PATCH / 2)));
      const y = Math.max(
        0,
        Math.min(info.height - PATCH, Math.round(info.height * fy - PATCH / 2)),
      );
      crops.push(
        await ffmpegRaw([
          "-i",
          file,
          "-frames:v",
          "1",
          "-vf",
          "crop=" + PATCH + ":" + PATCH + ":" + x + ":" + y,
        ]),
      );
    }
  out.patches = Buffer.concat(crops);
  return out;
}

/**
 * How far (0-255) a stretch near a strip edge may differ from main's beyond the most that
 * stretches as busy far from every strip edge differ, in either measure: the row-to-row step, or
 * the mean level of the row. A tinted band shows in the level even where JPEG spreads its edges
 * over a few rows, and a row painted twice or left out shows in the step.
 */
const SEAM_LIMIT = 4;
/** Columns a seam is measured over: narrow, so a seam across part of the width still shows. */
const SEAM_WINDOW = 64;
/**
 * The defects the gate must catch: any band 1 to SEAM_REACH rows tall and SEAM_WINDOW or more
 * columns wide that touches the rows within SEAM_REACH of a strip edge. Every such band has a row,
 * and its top or its bottom, within SEAM_REACH rows of the edge, so every row from edge -
 * SEAM_REACH to edge + SEAM_REACH is measured.
 */
const SEAM_REACH = 16;
/** Rows from every strip edge beyond which stretches set the level a seam is measured above. */
const SEAM_FAR = 40;
/**
 * How busy main's picture is at a stretch: its largest mean row-to-row step over the rows within
 * SEAM_BUSY of it. Reading layers at about the size they are drawn softens a sharp edge in a
 * layer a little wherever it lies, so a stretch is held to stretches as busy as it.
 */
const SEAM_BUSY = 2;
/** Width, in step levels, of the busyness classes stretches are compared within. */
const SEAM_CLASS = 2;
/**
 * The planted controls, each SEAM_CONTROL_WIDTH px wide at 15% white: a 1 px line, a 4 px band
 * and a 16 px band, centred on the first strip edge, and the same starting SEAM_CONTROL_OFFSET
 * rows past the second (so that only its top is near the edge).
 */
const SEAM_CONTROL_WIDTH = 500;
const SEAM_CONTROL_OFFSET = 9;
const SEAM_CONTROLS = [1, 4, 16].flatMap((height) => [
  { name: height + " px at the edge", height, edge: 1, top: -Math.floor(height / 2) },
  { name: height + " px offset", height, edge: 2, top: SEAM_CONTROL_OFFSET },
]);

/**
 * Row y of an rgb24 output against main's, per column as running sums over the channels (sums[x]
 * covers columns before x): `step`, the absolute difference between the output's step from row
 * y - 1 to row y and main's; `level`, the output's value less main's; `busy`, main's own step.
 */
function rowSums(out, ref, width, y) {
  const line = width * 3;
  const step = new Float64Array(width + 1);
  const level = new Float64Array(width + 1);
  const busy = new Float64Array(width + 1);
  for (let x = 0, i = y * line; x < width; x++) {
    let s = 0;
    let l = 0;
    let b = 0;
    for (let c = 0; c < 3; c++, i++) {
      s += Math.abs(out[i] - out[i - line] - (ref[i] - ref[i - line]));
      l += out[i] - ref[i];
      b += Math.abs(ref[i] - ref[i - line]);
    }
    step[x + 1] = step[x] + s;
    level[x + 1] = level[x] + l;
    busy[x + 1] = busy[x] + b;
  }
  return { step, level, busy };
}

const windowMean = (sums, x) => (sums[x + SEAM_WINDOW] - sums[x]) / (SEAM_WINDOW * 3);

/** The strip edges of a result `height` rows tall drawn `rows` at a time. */
function stripEdges(height, rows) {
  const edges = [];
  for (let edge = rows; edge < height; edge += rows) edges.push(edge);
  return edges;
}

/**
 * Rows from..to of an output against main's: each row's sums (rowSums), and main's busyness
 * (SEAM_BUSY) at a row and column.
 */
function readRows(out, ref, width, height, from, to) {
  const first = Math.max(1, from - SEAM_BUSY);
  const last = Math.min(height - 1, to + SEAM_BUSY);
  const sums = [];
  for (let y = first; y <= last; y++) sums.push(rowSums(out, ref, width, y));
  return {
    at: (y) => sums[y - first],
    busy: (y, x) => {
      let most = 0;
      for (let k = Math.max(first, y - SEAM_BUSY); k <= Math.min(last, y + SEAM_BUSY); k++)
        most = Math.max(most, windowMean(sums[k - first].busy, x));
      return most;
    },
  };
}

const busyClass = (levels, busy) => Math.min(levels.length - 1, Math.floor(busy / SEAM_CLASS));

/** A stretch's two measures: its mean step difference and its absolute mean level difference. */
const measures = (row, x) => ({
  step: windowMean(row.step, x),
  level: Math.abs(windowMean(row.level, x)),
});

/**
 * For each busyness class and measure, the most any SEAM_WINDOW-wide stretch (every 8th column)
 * of a row at least SEAM_FAR rows from every strip edge, with main's picture at most that busy
 * there, differs from main's: what drawing in strips does away from strip edges. It is read from
 * the output under test and holds for its controls too, which change only rows near an edge.
 */
function seamLevels(out, ref, width, height, rows) {
  const classes = Math.ceil(256 / SEAM_CLASS) + 1;
  const levels = { step: new Float64Array(classes), level: new Float64Array(classes) };
  const edges = stripEdges(height, rows);
  for (let y = 1; y < height; y++) {
    if (edges.some((edge) => Math.abs(y - edge) < SEAM_FAR)) continue;
    const read = readRows(out, ref, width, height, y, y);
    for (let x = 0; x + SEAM_WINDOW <= width; x += 8) {
      const c = busyClass(levels.step, read.busy(y, x));
      const m = measures(read.at(y), x);
      levels.step[c] = Math.max(levels.step[c], m.step);
      levels.level[c] = Math.max(levels.level[c], m.level);
    }
  }
  for (const each of [levels.step, levels.level])
    for (let c = 1; c < classes; c++) each[c] = Math.max(each[c], each[c - 1]);
  return levels;
}

/**
 * The worst strip edge of an rgb24 output against main's. Around each multiple of rows, for every
 * row from edge - SEAM_REACH to edge + SEAM_REACH and every SEAM_WINDOW-wide stretch of columns:
 * how much more the stretch differs from main's than `levels` allow for as busy a stretch
 * (seamLevels), in the worse of the two measures. `near` is that allowance, `measure` which
 * measure, and x the stretch's first column.
 */
function worstSeam(out, ref, width, height, rows, levels) {
  if (out.length !== ref.length || out.length !== width * height * 3 || width < SEAM_WINDOW)
    return { y: -1, x: -1, step: 999, near: 0, measure: "size" };
  let worst = { y: -1, x: -1, step: -Infinity, near: 0, measure: "step" };
  for (const edge of stripEdges(height, rows)) {
    const from = Math.max(1, edge - SEAM_REACH);
    const to = Math.min(height - 1, edge + SEAM_REACH);
    const read = readRows(out, ref, width, height, from, to);
    for (let y = from; y <= to; y++) {
      const row = read.at(y);
      for (let x = 0; x + SEAM_WINDOW <= width; x++) {
        const c = busyClass(levels.step, read.busy(y, x));
        const m = measures(row, x);
        for (const measure of ["step", "level"]) {
          const near = levels[measure][c];
          const step = m[measure] - near;
          if (step > worst.step) worst = { y, x, step, near, measure };
        }
      }
    }
  }
  return worst;
}

/**
 * The least that worstSeam scores one planted control: a SEAM_CONTROL_WIDTH-wide band of
 * control.height rows at 15% white, from control.top rows past strip edge control.edge, drawn on
 * the output in turn at every SEAM_CONTROL_WIDTH columns across it and centred on the stretch
 * where main's picture is busiest at the band's top row, where the gate allows the most.
 */
function seamControlStep(out, ref, width, height, rows, levels, control) {
  const line = width * 3;
  const edge = Math.min(rows * control.edge, Math.floor((height - 1) / rows) * rows);
  const top = Math.max(1, edge + control.top);
  const bottom = Math.min(height, top + control.height);
  const { busy } = readRows(out, ref, width, height, top, top);
  let busiest = 0;
  for (let x = 1; x + SEAM_WINDOW <= width; x++) if (busy(top, x) > busy(top, busiest)) busiest = x;
  const span = Math.min(SEAM_CONTROL_WIDTH, width);
  const starts = [Math.max(0, Math.min(width - span, busiest + SEAM_WINDOW / 2 - span / 2))];
  for (let x = 0; x < width; x += span) starts.push(Math.min(x, width - span));
  const planted = Buffer.from(out);
  let least = Infinity;
  for (const from of starts) {
    for (let y = top; y < bottom; y++)
      for (let i = y * line + from * 3, end = i + span * 3; i < end; i++)
        planted[i] = Math.round(out[i] + 0.15 * (255 - out[i]));
    least = Math.min(least, worstSeam(planted, ref, width, height, rows, levels).step);
    out.copy(planted, top * line, top * line, bottom * line);
  }
  return least;
}

function psnr(a, b) {
  if (a.length !== b.length || a.length === 0) return -1;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  const mse = sum / a.length;
  return mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse);
}

/** A JSON.stringify replacer writing every object's keys in sorted order. */
const sortedKeys = (_key, value) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)))
    : value;

const refName = (id, key) => id.replace(/[^a-z0-9]+/gi, "-") + "." + key + ".rgb";
const fullRefName = (c) => c.id.replace(/[^a-z0-9]+/gi, "-") + ".full." + c.format;

// ---------------------------------------------------------------------------
// One case

/** An expression for the first visible element under `selector` whose label matches `pattern`. */
const byText = (selector, pattern) =>
  "[...document.querySelectorAll(" +
  JSON.stringify(selector) +
  ")].find((el) => window.__bench.visible(el) && " +
  pattern.toString() +
  ".test(window.__bench.label(el)))";

async function runCase(env, c, mode) {
  const limits = LIMITS[mode];
  const { origin, scratch, chromePath } = env;
  const runId = c.id.replace(/[^a-z0-9]+/gi, "-") + "-" + mode;
  const work = mkdtempSync(path.join(scratch, runId + "-"));
  const { chrome, browser } = await launchChrome(chromePath, path.join(work, "profile"));
  const sessions = new Map();
  const live = new Map();
  const st = {
    downloads: [],
    choosers: 0,
    lastChooser: null,
    violations: [],
    peak: 0,
    rss: 0,
    baseline: null,
    exportPeak: 0,
  };
  const sampler = setInterval(() => {
    const rss = rendererRss(chrome.pid);
    if (rss > st.rss) st.rss = rss;
  }, 100);
  const finish = async () => {
    clearInterval(sampler);
    browser.close();
    const exited = new Promise((resolve) => chrome.once("exit", resolve));
    chrome.kill("SIGKILL");
    await withTimeout(exited, 10_000, "Chromium exit").catch(() => {});
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  try {
    const downloadDir = path.join(work, "downloads");
    mkdirSync(downloadDir, { recursive: true });
    await browser.send("Browser.setDownloadBehavior", {
      behavior: "allowAndName",
      downloadPath: downloadDir,
      eventsEnabled: true,
    });
    const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
    sessions.set(sessionId, "page");
    const shimOptions = (scope) => ({
      scope,
      area: Number.isFinite(limits.area) ? limits.area : null,
      bytes: Number.isFinite(limits.bytes) ? limits.bytes : null,
    });
    const paused = new Set();
    browser.on(async (method, params, sid) => {
      try {
        if (method === "Browser.downloadWillBegin")
          st.downloads.push({ guid: params.guid, name: params.suggestedFilename, done: false });
        else if (method === "Browser.downloadProgress" && params.state === "completed") {
          const d = st.downloads.find((x) => x.guid === params.guid);
          if (d) d.done = true;
        }
        if (method === "Target.detachedFromTarget" && params.sessionId) {
          sessions.delete(params.sessionId);
          live.delete(params.sessionId);
        }
        if (!sessions.has(sid)) return;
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
          st.choosers++;
          st.lastChooser = params;
        }
        if (method === "Runtime.consoleAPICalled") {
          const tag = params.args?.[0]?.value;
          if (tag === "__bm_live__") {
            live.set(sid, Number(params.args[2]?.value ?? 0));
            let sum = 0;
            for (const v of live.values()) sum += v;
            if (sum > st.peak) st.peak = sum;
            if (st.baseline !== null) {
              if (sum > st.exportPeak) st.exportPeak = sum;
            } else if (sum > limits.bytes && !st.violations.some((v) => v.startsWith("tab memory")))
              st.violations.push(
                "tab memory: live canvas memory reached " + (sum / MB).toFixed(1) + " MB",
              );
          } else if (tag === "__bm_violation__") {
            st.violations.push(String(params.args[1]?.value) + " " + String(params.args[2]?.value));
          }
        }
        if (method === "Debugger.paused" && !paused.has(sid)) {
          paused.add(sid);
          const frame = params.callFrames?.[0]?.callFrameId;
          const install = shimScript(shimOptions("worker"));
          if (frame !== undefined)
            await browser
              .send(
                "Debugger.evaluateOnCallFrame",
                { callFrameId: frame, expression: install },
                sid,
              )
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
          sessions.set(child, type);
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
      } catch {
        // A session that closed mid-request.
      }
    });

    const send = (method, params = {}) => browser.send(method, params, sessionId);
    const evaluate = async (expression, ms = 30_000) => {
      const result = await withTimeout(
        send("Runtime.evaluate", {
          expression,
          awaitPromise: true,
          returnByValue: true,
          userGesture: true,
        }),
        ms,
        "evaluate",
      );
      if (result.exceptionDetails)
        throw new Error(
          result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
        );
      return result.result.value;
    };
    const bench = (call) => evaluate(PAGE_HELPERS + ";window.__bench." + call, 10_000);
    const click = async (expression, what) => {
      const point = await evaluate(
        "(() => { const el = (" +
          expression +
          "); if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()",
      );
      if (point === null) throw new Error("no " + what + " to click");
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
        await send("Input.dispatchMouseEvent", {
          type,
          x: point.x,
          y: point.y,
          button: type === "mouseMoved" ? "none" : "left",
          clickCount: 1,
        });
    };
    const failureMessage = async () => {
      const messages = await bench("messages()").catch(() => []);
      return messages.find((m) => FAILURE.test(m)) ?? null;
    };
    const waitReady = async (ms, what) => {
      const ok = await waitFor(async () => {
        if (st.violations.length > 0) return true;
        if ((await failureMessage()) !== null) return true;
        return bench("ready()").catch(() => false);
      }, ms);
      const message = await failureMessage();
      if (message !== null) throw new Error(what + ": " + message);
      if (!ok) throw new Error(what + ": the editor never became ready");
    };

    await send("Page.enable");
    await send("Runtime.enable");
    await send("Network.enable");
    await send("Network.setBypassServiceWorker", { bypass: true });
    await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 3,
      mobile: true,
    });
    await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await send("Emulation.setUserAgentOverride", { userAgent: IPHONE_UA, platform: "iPhone" });
    await send("Browser.grantPermissions", {
      origin,
      permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
    }).catch(() => {});
    await send("Page.setInterceptFileChooserDialog", { enabled: true });
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source: shimScript(shimOptions("page")),
    });
    await send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });

    const t0 = Date.now();
    const log = (what) =>
      process.env.BM_DEBUG &&
      console.warn("  " + c.id + " " + ((Date.now() - t0) / 1000).toFixed(1) + " s " + what);
    await send("Page.navigate", { url: origin + "/" });
    log("navigated");
    if (!(await waitFor(() => bench("home()").catch(() => false), 30_000)))
      throw new Error("Home never loaded");
    const choosers = st.choosers;
    await click(
      "document.querySelector('button[aria-label=\"Choose file\"]')",
      "Choose file button",
    );
    if (!(await waitFor(async () => st.choosers > choosers, 5_000)))
      throw new Error("no file chooser opened");
    const started = Date.now();
    await send("DOM.setFileInputFiles", {
      files: [path.join(BIG_FIXTURE_DIR, c.file)],
      backendNodeId: st.lastChooser.backendNodeId,
    });
    log("file set");
    await waitReady(OPEN_MS, "open");
    log("ready");
    const result = { openMs: Date.now() - started };

    if (c.edits !== undefined && st.violations.length === 0) {
      // A new project is stored without a state until its first change, so pick a tool first.
      const toolKey = "7";
      for (const type of ["keyDown", "keyUp"])
        await send("Input.dispatchKeyEvent", {
          type,
          key: toolKey,
          code: "Digit" + toolKey,
          text: type === "keyDown" ? toolKey : undefined,
          windowsVirtualKeyCode: toolKey.charCodeAt(0),
        });
      if (
        !(await waitFor(
          async () => (await evaluate("(" + storedState.toString() + ")()")) !== "null",
          10_000,
        ))
      )
        throw new Error("the project state was never stored");
      await sleep(500);
      await send("Page.navigate", { url: origin + "/__bench-blank" });
      await sleep(1_000);
      const wrote = await evaluate(
        "(" +
          injectEdits.toString() +
          ")(" +
          JSON.stringify(EDITS[c.edits] ?? LAYER_EDITS[c.edits].body) +
          ", " +
          JSON.stringify(LAYER_EDITS[c.edits]?.extras ?? {}) +
          ")",
      );
      await send("Page.navigate", { url: origin + "/" });
      await waitReady(OPEN_MS, "reopen");
      await sleep(1_500);
      const after = await evaluate("(" + storedState.toString() + ")()");
      const want = JSON.parse(wrote);
      const got = JSON.parse(after);
      // Key order aside: the editor may write an annotation's fields in another order.
      const same = (a, b) => JSON.stringify(a, sortedKeys) === JSON.stringify(b, sortedKeys);
      for (const key of ["crop", "rotation", "redactions", "annotations", "cropEnabled"])
        if (key in want && !same(want[key], got?.[key]))
          throw new Error("the reopened project lost its " + key);
    }

    let output = null;
    if (c.action !== "open" && st.violations.length === 0) {
      st.baseline = 0;
      for (const v of live.values()) st.baseline += v;
      st.exportPeak = st.baseline;
      const exportStarted = Date.now();
      if (c.action === "copy") {
        await click(byText("button, [role=menuitem]", /^Copy image$/), "Copy image button");
      } else {
        await click(
          "document.querySelector('button[aria-label=\"Export format\"]')",
          "Export format menu",
        );
        await sleep(400);
        await click(
          byText("[role=menuitem], [role=menuitemradio]", new RegExp("^Export .*" + c.format, "i")),
          "Export " + c.format,
        );
      }
      const clipCount = () => evaluate("self.__bm.clipInfo()").then((x) => x.length);
      const wrote = await waitFor(async () => {
        if (st.violations.length > 0) return true;
        if ((await failureMessage()) !== null) return true;
        if (c.action === "copy") return (await clipCount()) > 0;
        return st.downloads.some((d) => d.done);
      }, EXPORT_MS);
      result.exportMs = Date.now() - exportStarted;
      const message = await failureMessage();
      if (message !== null) throw new Error(c.action + ": " + message);
      if (st.violations.length === 0) {
        if (!wrote) throw new Error(c.action + " wrote nothing in " + EXPORT_MS / 1000 + " s");
        await sleep(1_000);
        const file = path.join(scratch, runId + "-output." + c.format);
        if (c.action === "copy") {
          const clips = await evaluate("self.__bm.clipInfo()");
          if (clips.length !== 1) throw new Error("copied " + clips.length + " images");
          const parts = [];
          for (let start = 0; start < clips[0].size; start += 8 * MB) {
            const b64 = await evaluate(
              "self.__bm.clipChunk(0, " + start + ", " + (start + 8 * MB) + ")",
              60_000,
            );
            parts.push(Buffer.from(b64, "base64"));
          }
          writeFileSync(file, Buffer.concat(parts));
        } else {
          const done = st.downloads.filter((d) => d.done);
          if (st.downloads.length !== 1 || done.length !== 1)
            throw new Error("wrote " + st.downloads.length + " downloads");
          const bytes = readFileSync(path.join(downloadDir, done[0].guid));
          writeFileSync(file, bytes);
          if (
            !done[0].name.toLowerCase().endsWith("." + (c.format === "jpeg" ? "jpg" : c.format)) &&
            !done[0].name.toLowerCase().endsWith("." + c.format)
          )
            throw new Error("downloaded " + done[0].name + ", not ." + c.format);
        }
        const bytes = readFileSync(file);
        if (!MAGIC[c.format](bytes)) throw new Error("the output is not a " + c.format + " file");
        output = file;
      }
    }

    // Let the editor settle and collect every scope's report.
    await sleep(500);
    result.output = output;
    return result;
  } finally {
    await finish();
    st.final = {
      peak: st.peak,
      rss: st.rss,
      violations: st.violations,
      baseline: st.baseline,
      added: st.baseline === null ? null : st.exportPeak - st.baseline,
    };
    env.stats.set(c.id + "|" + mode, st.final);
  }
}

async function judge(env, c, mode) {
  const started = Date.now();
  let row;
  try {
    const result = await withTimeout(runCase(env, c, mode), CASE_TIMEOUT_MS, c.id);
    const st = env.stats.get(c.id + "|" + mode);
    const limits = LIMITS[mode];
    row = {
      status: "pass",
      detail: "",
      peak: st.peak,
      added: st.added,
      rss: st.rss,
      openMs: result.openMs,
      exportMs: result.exportMs,
    };
    const problems = [...st.violations];
    if (st.baseline === null) {
      if (st.peak > limits.bytes && !problems.some((p) => p.startsWith("tab memory")))
        problems.push("tab memory: " + (st.peak / MB).toFixed(1) + " MB");
    } else if (st.added > limits.added)
      problems.push(
        "export memory: added " +
          (st.added / MB).toFixed(1) +
          " MB to the editor's " +
          (st.baseline / MB).toFixed(1) +
          " MB",
      );
    const mainPeak = mode === "ref" ? undefined : env.ref.items[c.id]?.peak;
    if (mainPeak !== undefined && st.peak > mainPeak)
      problems.push(
        "tab memory peaked at " +
          (st.peak / MB).toFixed(1) +
          " MB, main at " +
          (mainPeak / MB).toFixed(1) +
          " MB",
      );
    if (st.rss > limits.rss) problems.push("renderer memory " + (st.rss / MB).toFixed(0) + " MB");
    if (problems.length === 0 && result.output !== null) {
      const info = await probe(result.output);
      const got = await samples(result.output, info);
      row.size = info.width + "x" + info.height;
      if (mode === "ref") {
        mkdirSync(refDir, { recursive: true });
        for (const [key, buf] of Object.entries(got))
          writeFileSync(path.join(refDir, refName(c.id, key)), buf);
        if (c.full !== undefined)
          writeFileSync(path.join(refDir, fullRefName(c)), readFileSync(result.output));
        env.refOut[c.id] = { width: info.width, height: info.height, peak: st.peak };
      } else {
        const want = env.ref.items[c.id];
        if (info.width !== want.width || info.height !== want.height)
          problems.push(
            "exported " +
              info.width +
              "x" +
              info.height +
              ", full size is " +
              want.width +
              "x" +
              want.height,
          );
        else {
          let worst = 99;
          for (const [key, buf] of Object.entries(got)) {
            const file = path.join(refDir, refName(c.id, key));
            worst = Math.min(worst, existsSync(file) ? psnr(buf, readFileSync(file)) : -1);
          }
          row.psnr = Number(worst.toFixed(1));
          if (worst < c.psnr)
            problems.push(
              "pixels differ from the reference (PSNR " +
                worst.toFixed(1) +
                " dB < " +
                c.psnr +
                ")",
            );
          if (c.full !== undefined) {
            const out = await ffmpegRaw(["-i", result.output]);
            const ref = await ffmpegRaw(["-i", path.join(refDir, fullRefName(c))]);
            const whole = psnr(out, ref);
            row.full = Number(whole.toFixed(1));
            if (c.strips !== undefined) {
              const levels = seamLevels(out, ref, info.width, info.height, c.strips);
              const seam = worstSeam(out, ref, info.width, info.height, c.strips, levels);
              row.seam = Number(seam.step.toFixed(1));
              if (seam.step > SEAM_LIMIT)
                problems.push(
                  "a seam at row " +
                    seam.y +
                    ", columns " +
                    seam.x +
                    "-" +
                    (seam.x + SEAM_WINDOW - 1) +
                    ": its " +
                    seam.measure +
                    " differs from main's by " +
                    seam.step.toFixed(1) +
                    " more than stretches as busy far from the edges (" +
                    seam.near.toFixed(1) +
                    ") > " +
                    SEAM_LIMIT,
                );
              const controls = SEAM_CONTROLS.map((control) => ({
                name: control.name,
                step: seamControlStep(out, ref, info.width, info.height, c.strips, levels, control),
              }));
              row.seamControls = controls.map((control) => Number(control.step.toFixed(1)));
              for (const control of controls)
                if (control.step <= SEAM_LIMIT)
                  problems.push(
                    "the seam gate can't see the planted " +
                      SEAM_CONTROL_WIDTH +
                      " px wide band, " +
                      control.name +
                      " (" +
                      control.step.toFixed(1) +
                      " <= " +
                      SEAM_LIMIT +
                      ")",
                  );
            }
            if (whole < c.full)
              problems.push(
                "the output differs from main's (PSNR " +
                  whole.toFixed(1) +
                  " dB < " +
                  c.full +
                  ")",
              );
          }
        }
      }
    } else if (problems.length === 0 && c.action !== "open") problems.push("no output");
    if (problems.length > 0)
      row = { ...row, status: "fail", detail: problems.slice(0, 3).join("; ") };
  } catch (cause) {
    const st = env.stats.get(c.id + "|" + mode);
    const reason = cause instanceof Error ? cause.message.split("\n")[0] : String(cause);
    const violations = st?.violations ?? [];
    row = {
      status: "fail",
      detail: [...violations.slice(0, 2), reason].join("; "),
      peak: st?.peak ?? 0,
      added: st?.added ?? null,
      rss: st?.rss ?? 0,
    };
  }
  row.wall = Date.now() - started;
  return row;
}

// ---------------------------------------------------------------------------

const arg = (name) =>
  process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null;

async function main() {
  const set = arg("--set") ?? "main";
  const only = arg("--only") === null ? null : new RegExp(arg("--only"));
  const jsonOut = arg("--json");
  const plant = process.argv.includes("--plant");
  const writeRef = process.argv.includes("--write-ref");
  const jobs = Number(arg("--jobs") ?? 4);
  const mode = writeRef ? "ref" : plant ? "plant" : "phone";
  if (set !== "main" && set !== "holdout") throw new Error("--set must be main or holdout");
  const chromePath = findChrome();
  if (chromePath === null)
    throw new Error(
      "No Chromium found. Set CHROME_PATH or install Playwright's " + PINNED_BUILD + ".",
    );

  const blind = [];
  for (const [name, expected] of Object.entries(EXPECTED)) {
    const list = CASES.filter((c) => c.set === name);
    if (list.length !== expected || new Set(list.map((c) => c.id)).size !== expected)
      blind.push(name + " list has " + list.length + " cases, want " + expected);
  }
  for (const [name, sha] of Object.entries(FIXTURES)) {
    const file = path.join(BIG_FIXTURE_DIR, name);
    const got = existsSync(file)
      ? createHash("sha256").update(readFileSync(file)).digest("hex")
      : "missing";
    if (got !== sha)
      blind.push("fixture " + name + " is " + got.slice(0, 12) + " (run make-big-fixtures.mjs)");
  }

  const scratch = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), "big-media-"));
  const cleanup = [
    () => rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  ];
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

  const probeBrowser = await launchChrome(chromePath, path.join(scratch, "probe-profile"));
  const browserVersion = (await probeBrowser.browser.send("Browser.getVersion")).product;
  probeBrowser.browser.close();
  probeBrowser.chrome.kill("SIGKILL");

  const ref = existsSync(refFile) ? JSON.parse(readFileSync(refFile, "utf8")) : null;
  if (!writeRef) {
    if (ref === null) blind.push("no reference at " + refFile);
    else {
      if (ref.browser !== browserVersion)
        blind.push("browser " + browserVersion + ", references recorded on " + ref.browser);
      for (const c of CASES)
        if (c.action !== "open" && ref.items[c.id]?.peak === undefined)
          blind.push("no reference for " + c.id);
        else if (c.full !== undefined && !existsSync(path.join(refDir, fullRefName(c))))
          blind.push("no full reference for " + c.id);
    }
  }
  const env = { origin, scratch, chromePath, stats: new Map(), ref, refOut: {} };

  const selected = CASES.filter(
    (c) => (writeRef || c.set === set) && (only === null || only.test(c.id)),
  );
  const pool = async (list) => {
    const rows = Array.from({ length: list.length });
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.max(1, jobs) }, async () => {
        while (next < list.length) {
          const i = next++;
          const c = list[i];
          const row = await judge(env, c, mode);
          rows[i] = { id: c.id, ...row };
          console.warn(
            (row.status === "pass" ? "pass  " : "FAIL  ") +
              c.id.padEnd(22) +
              " canvas " +
              ((row.peak ?? 0) / MB).toFixed(0).padStart(5) +
              " MB" +
              (row.added !== undefined && row.added !== null
                ? "  added " + (row.added / MB).toFixed(0).padStart(4) + " MB"
                : "") +
              "  rss " +
              ((row.rss ?? 0) / MB).toFixed(0).padStart(5) +
              " MB" +
              "  " +
              ((row.wall ?? 0) / 1000).toFixed(0) +
              " s" +
              (row.size ? "  " + row.size : "") +
              (row.psnr !== undefined ? "  " + row.psnr + " dB" : "") +
              (row.full !== undefined ? "  full " + row.full + " dB" : "") +
              (row.seam !== undefined ? "  seam " + row.seam : "") +
              (row.seamControls !== undefined ? "  controls " + row.seamControls.join("/") : "") +
              (row.detail ? "  [" + row.detail + "]" : ""),
          );
        }
      }),
    );
    return rows;
  };

  if (blind.length > 0 && !writeRef) {
    console.warn("\nThe bench can't see the app: " + blind.join("; "));
    process.stdout.write("SCORE 999 (BLIND)\n");
    return 2;
  }
  const rows = await pool(selected);
  if (jsonOut)
    writeFileSync(jsonOut, JSON.stringify({ browser: browserVersion, mode, set, rows }, null, 2));

  if (writeRef) {
    const failed = rows.filter((r) => r.status !== "pass");
    if (failed.length > 0 || blind.length > 0) {
      console.warn(
        "\nReference run failed: " +
          [...blind, ...failed.map((r) => r.id + " " + r.detail)].join("; "),
      );
      return 2;
    }
    const fixtures = Object.fromEntries(Object.keys(FIXTURES).map((n) => [n, FIXTURES[n]]));
    writeFileSync(
      refFile,
      JSON.stringify({ browser: browserVersion, fixtures, items: env.refOut }, null, 2) + "\n",
    );
    console.warn("\nWrote " + Object.keys(env.refOut).length + " references for " + browserVersion);
    return 0;
  }
  if (plant) {
    const seen = rows.filter((r) => r.status === "pass");
    console.warn(
      "\nPlanted limits: " + (rows.length - seen.length) + "/" + rows.length + " cases failed",
    );
    if (seen.length > 0) {
      process.stdout.write("PLANT BLIND " + seen.map((r) => r.id).join(" ") + "\n");
      return 2;
    }
    process.stdout.write("PLANT OK " + rows.length + "/" + rows.length + "\n");
    return 0;
  }
  const inSet = CASES.filter((c) => c.set === set);
  const failing = rows.filter((r) => r.status !== "pass").length + (inSet.length - rows.length);
  const peakMb = Math.max(0, ...rows.map((r) => (r.peak ?? 0) / MB));
  const score = failing + peakMb / 100;
  console.warn(
    "\n" +
      browserVersion +
      ": " +
      rows.length +
      " of " +
      inSet.length +
      " " +
      set +
      " cases run, " +
      failing +
      " failing, peak canvas " +
      peakMb.toFixed(1) +
      " MB",
  );
  process.stdout.write(
    "FAILING " + failing + (rows.length < inSet.length ? " (PARTIAL)" : "") + "\n",
  );
  process.stdout.write("PEAK_CANVAS_MB " + peakMb.toFixed(1) + "\n");
  if (set === "holdout")
    process.stdout.write("HOLDOUT " + (inSet.length - failing) + "/" + inSet.length + "\n");
  process.stdout.write("SCORE " + score.toFixed(2) + "\n");
  return 0;
}

withTimeout(main(), TOTAL_TIMEOUT_MS, "Bench").then(
  (code) => process.exit(code),
  (cause) => {
    console.error(cause instanceof Error ? cause.stack : cause);
    process.exit(2);
  },
);
