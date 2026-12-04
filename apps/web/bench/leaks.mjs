#!/usr/bin/env node
/**
 * Leak bench: open, edit, export and close 200 files of every kind, then count what is still
 * alive.
 *
 *   node apps/web/bench/leaks.mjs [--holdout] [--files <n>] [--json out.json] [--dist <dir>]
 *                                 [--trace] [--settle <ms>]
 *
 * Builds the production bundle (or serves --dist) and drives a pinned headless Chromium over the
 * DevTools protocol through the real UI, in LANES pages at once (one browser context each). Each
 * page opens its share of the files one after another through the file chooser, makes an edit,
 * exports or copies, checks what came out, and closes the file.
 *
 * A counting shim is installed over the DevTools protocol before any app code, in the page and in
 * every worker, so it never ships in the bundle. It tracks every handle the app gets:
 *
 *   VideoFrame   new VideoFrame, clone(), VideoDecoder output, ImageDecoder.decode, messages
 *   AudioData    new AudioData, clone(), AudioDecoder output, messages
 *   ImageBitmap  createImageBitmap, OffscreenCanvas.transferToImageBitmap, messages
 *   ObjectURL    URL.createObjectURL minus URL.revokeObjectURL
 *   Codec        Video/AudioDecoder, Video/AudioEncoder and ImageDecoder not closed
 *   Worker       dedicated workers still running (from the protocol's own target list)
 *
 * A frame, sample or bitmap counts as live until it is closed or transferred (its size reads 0),
 * whether or not anything still references it: one the garbage collector reclaims unclosed is
 * still a leak. After the last close the bench waits --settle ms (default 35 s, longer than the
 * app's own delayed revocations of download URLs), collects garbage, and counts.
 *
 * Score: SCORE <live handles + 100 per failed file>. A file fails when it can't be opened, edited,
 * exported or closed, when an export, copy, filmstrip tile or Home thumbnail is black or missing
 * (a frame closed too early; an export is judged composited onto black, so a transparent one
 * counts as black; every column of the filmstrip must be drawn; Home's thumbnail is judged from a
 * screenshot of where it paints, so CSS that hides, clips or darkens it counts as missing), when
 * a video export of a source with sound lacks its audio track or changes its channel count (or
 * keeps a track after the edit muted every clip), or when it never
 * ran. HEAP_DELTA_MB is the JS heap of each page after garbage collection at the end, minus the
 * same after its first WARMUP files, averaged over the pages; it is reported, not scored.
 * --holdout runs a disjoint file set in another order and prints the same lines with HOLDOUT_ in
 * front. If the fixtures, browser or case counts differ from the frozen ones the bench prints the
 * worst score and exits 2.
 *
 * Chromium: CHROME_PATH, else Playwright's chrome-headless-shell build 1255. Needs ffmpeg on PATH.
 * External requests and the service worker are blocked.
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
const fixtureRoot = path.join(here, "fixtures");

const LANES = 4;
const FILES = 200;
const HOLDOUT_FILES = 80;
const WARMUP = 4;
const FAIL_WEIGHT = 100;
const SETTLE_MS = 35_000;
const OPEN_MS = 60_000;
const EXPORT_MS = 90_000;
const FILMSTRIP_MS = 20_000;
const FILE_TIMEOUT_MS = 240_000;
const TOTAL_TIMEOUT_MS = 60 * 60_000;
const PINNED_BUILD = "chromium_headless_shell-1255";
/** The Chromium version PINNED_BUILD ships; any other must be chosen on purpose with CHROME_PATH. */
const PINNED_VERSION = "HeadlessChrome/159.0.8154.6";
/** Luma (0-255) below which every sampled pixel of a picture counts as black. */
const BLACK_LUMA = 40;
/** Mean RGB difference (0-255) over which Home's screenshot is not its thumbnail's picture. */
const THUMB_DIFF = 24;

// ---------------------------------------------------------------------------
// Frozen corpus

/** sha256 of each fixture, relative to bench/fixtures; a changed fixture makes the bench blind. */
const FIXTURES = {
  "canary.jpg": "b81cc4ebd62adaf629e9ffef14c31c249b306cdd4485f269f879a3fefbe4a01d",
  "canary.png": "fd962c6442b132f9f50f8806648348edb6cd79f299ad170453eb1fe1f5f26c47",
  "canary.webp": "a005f24d4f97cf63b1c05fd6a6af438c5e9f9daea765fed7ee8d64afde310da8",
  "formats/animated.gif": "93aa99a1107f6fcf1c710fd8dacd209e50db1d154db6abb7ee8a27474f43b393",
  "formats/android-10bit.avif": "c356319490585be3bb0cd2a35a88f1c33b5624155c407fc9ce2b6cda307c0df3",
  "formats/iphone-portrait.heic":
    "46615dd67bafc91cd5aa7812445e9bf456f32215f2ab7f7a70467773fbef22b9",
  "formats/screenshot-iphone.png":
    "e028e65a5021070a5563b7bf7f2ee058b9a5400d043ff9b5c520ef9017d9f830",
  "formats/IMG_0043.JPG": "3781daed05878f05d9d3f656240a9c3b96a29f21163c5c15f3403b6e5d3fa435",
  "leaks/pattern.bmp": "540a7da492dc99101f7c6679363d8f9df414657f72bb348c60f69c35aa99954b",
  "cancel/cancel.png": "3b81f31d410a8093ab7c051b4048a443b0ddd71cde011971b59fa66daff8201d",
  "canary.mp4": "60c53575c4138720d474ff532d2771920713b67424c999a6452c03f5649f8daf",
  "canary.webm": "d0c190b6e9e9177b94a443d60601495358eba482a0ab951b13f8bcd6f1c2c354",
  "canary-iphone.mov": "3cbc16d66100ba2d8da294a7771b5e2083128ebb98b9b546ea4bcfd6039757cb",
  "canary-vorbis.webm": "1495527b3e6605212e82f622c956a04b22e7dbf6791199ef81ed378d3f9891fb",
  "frames/h264-30.mp4": "418f881b75cad9743bb5da111284d66fff324eff3c9a1955202952923576a44a",
  "frames/vp9-25.webm": "f157f9c1c7e34a01e88bea31b3b451a44b346fe3977ad6f4978d41f07c094c98",
  "frames/av1-60.webm": "06146e1318231eb2683f200b543a703a22daa26cd374e38287ee79fea908c777",
  "frames/h264-vfr.mp4": "de2ea78bbb58b32692ddd964f339b1f3a5a39061d640ea761f2d6b811c36e6ea",
  "leaks/clip.mkv": "b1d430f0e5e824ab3c9bd359c03c0909825f780e59031ed4a15987af80978337",
  "leaks/clip.m4v": "a3a63da6e43600ebf7321a3c606f2798043189e8716b88b67ca9515573fc8316",
  "leaks/silent.mp4": "42f58d569202bc2fab80c79854f2641735f505f2048db38f49866a4e69916225",
};

const HOLDOUT_FIXTURES = {
  "formats-holdout/rotated-8.jpg":
    "aad3dd7774f8fa7b1f74acf313a1f21676d52f0c412c3b6301bb576f99d0170f",
  "formats-holdout/lossless-anim.webp":
    "ac917efb869cef347e6df6f3802f1cf6d5c44903dcf0f55819a4a98422391ecf",
  "formats-holdout/anim-portrait.avif":
    "d8051d00e64bd00e1e79ab7130c3a42ac6bf7885ee122af39c6183166f89939f",
  "formats-holdout/upside-down.heic":
    "e52a1d4f61e7c78622cc35fe243bcf00d338e324cdf16704e1d1b945264c4200",
  "formats/pixel-ultrahdr.jpg": "536116852d8088227a22c10c3e0635da794bb9f56eec377a7470cd10c5257b7f",
  "formats/animated.webp": "761cdb47c20ef07faa51a5582573a30b7efc430839fa62893a023f754c8ca12a",
  "canary-pce.mp4": "dbbbf46e32c101ea71d98c145b12cbec33d07441e5f5fdaf0fab3641e672cbb5",
  "frames/h264-2997.mp4": "e9ffb66daf2ab2acf6ca6edbb2ce9edbfbb9234935c6cc62c02052a15c90e30d",
  "frames/h264-23976.mp4": "a41145061f243777ed5080b688104904a039e0246cc46ea4b3fb7f789f514a65",
  "frames-ext/h264-bframes.mp4": "7fafc339392a0aa173beec4a533692f766f95bace1a15283f9f5ebebd0dbb507",
  "frames-ext/h264-picture.mp4": "2bb794426dddf6b6cc9e35fa639160e64144186308bb9ebe278e4947ce462dbb",
  "cancel/cancel.mp4": "3b90db745810522b2207810eea0b8b159e7c56ba82e86a700af866237bf78916",
};

const VIDEO = /\.(mp4|webm|mov|mkv|m4v)$/i;

/** What a file of each kind can go through; each file takes the next one in turn. */
const ACTIONS = {
  image: ["png", "copy", "jpeg", "draw", "webp"],
  video: ["mp4", "frame", "trim", "webm", "play"],
};

// ---------------------------------------------------------------------------
// Counting shim, run before any page or worker script

function shimScript(options) {
  return "(" + installShim.toString() + ")(" + JSON.stringify(options) + ");";
}

/* eslint-disable */
function installShim({ scope, trace }) {
  const g = self;
  if (g.__leaks) return;
  const kinds = ["VideoFrame", "AudioData", "ImageBitmap", "Codec"];
  const live = Object.fromEntries(kinds.map((k) => [k, new Set()]));
  const created = {
    VideoFrame: 0,
    AudioData: 0,
    ImageBitmap: 0,
    Codec: 0,
    ObjectURL: 0,
    Worker: 0,
  };
  const seen = new WeakSet();
  const stacks = new WeakMap();
  const urls = new Map();
  const real = {
    createImageBitmap: g.createImageBitmap?.bind(g),
    createObjectURL: g.URL.createObjectURL.bind(g.URL),
    revokeObjectURL: g.URL.revokeObjectURL.bind(g.URL),
  };
  const done = {
    VideoFrame: (f) => {
      try {
        return f.codedWidth === 0;
      } catch {
        return true;
      }
    },
    AudioData: (a) => {
      try {
        return a.format === null || a.numberOfFrames === 0;
      } catch {
        return true;
      }
    },
    ImageBitmap: (b) => {
      try {
        return b.width === 0 && b.height === 0;
      } catch {
        return true;
      }
    },
    Codec: (c) => {
      try {
        return c.state === "closed" || c.closed === true;
      } catch {
        return true;
      }
    },
  };
  const where = () => {
    if (!trace) return "";
    const lines = String(new Error().stack).split("\n").slice(3, 9);
    return lines.map((l) => l.trim().replace(/https?:\/\/[^/]+\//, "")).join(" < ");
  };
  let adds = 0;
  const sweep = () => {
    for (const k of kinds) for (const obj of live[k]) if (done[k](obj)) live[k].delete(obj);
  };
  const track = (kind, obj) => {
    if (obj === null || typeof obj !== "object" || seen.has(obj)) return obj;
    if (done[kind](obj)) return obj;
    seen.add(obj);
    live[kind].add(obj);
    created[kind]++;
    if (trace) stacks.set(obj, where());
    if (++adds % 256 === 0) sweep();
    return obj;
  };
  const scan = (value, depth) => {
    if (value === null || typeof value !== "object" || depth > 4) return;
    if (g.VideoFrame && value instanceof g.__VideoFrame) return void track("VideoFrame", value);
    if (g.AudioData && value instanceof g.__AudioData) return void track("AudioData", value);
    if (g.ImageBitmap && value instanceof ImageBitmap) return void track("ImageBitmap", value);
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Blob) return;
    if (Array.isArray(value)) for (const v of value) scan(v, depth + 1);
    else if (Object.getPrototypeOf(value) === Object.prototype)
      for (const v of Object.values(value)) scan(v, depth + 1);
  };

  const wrapCtor = (name, onNew) => {
    const Real = g[name];
    if (typeof Real !== "function") return;
    g["__" + name] = Real;
    g[name] = new Proxy(Real, {
      construct(target, args, newTarget) {
        const fixed = onNew.before ? onNew.before(args) : args;
        const obj = Reflect.construct(target, fixed, newTarget === g[name] ? target : newTarget);
        onNew.after(obj);
        return obj;
      },
    });
  };
  wrapCtor("VideoFrame", { after: (f) => track("VideoFrame", f) });
  wrapCtor("AudioData", { after: (a) => track("AudioData", a) });
  if (g.__VideoFrame) {
    const clone = g.__VideoFrame.prototype.clone;
    g.__VideoFrame.prototype.clone = function () {
      return track("VideoFrame", clone.call(this));
    };
  }
  if (g.__AudioData) {
    const clone = g.__AudioData.prototype.clone;
    g.__AudioData.prototype.clone = function () {
      return track("AudioData", clone.call(this));
    };
  }
  for (const [name, kind] of [
    ["VideoDecoder", "VideoFrame"],
    ["AudioDecoder", "AudioData"],
  ]) {
    wrapCtor(name, {
      before: ([init, ...rest]) => {
        if (!init || typeof init.output !== "function") return [init, ...rest];
        const output = init.output;
        return [{ ...init, output: (x) => output(track(kind, x)) }, ...rest];
      },
      after: (c) => track("Codec", c),
    });
  }
  wrapCtor("VideoEncoder", { after: (c) => track("Codec", c) });
  wrapCtor("AudioEncoder", { after: (c) => track("Codec", c) });
  wrapCtor("ImageDecoder", { after: (c) => track("Codec", c) });
  if (g.__ImageDecoder) {
    const decode = g.__ImageDecoder.prototype.decode;
    g.__ImageDecoder.prototype.decode = function (...args) {
      return decode.apply(this, args).then((r) => {
        if (r && r.image) track("VideoFrame", r.image);
        return r;
      });
    };
  }
  if (real.createImageBitmap) {
    g.createImageBitmap = function (...args) {
      return real.createImageBitmap(...args).then((b) => track("ImageBitmap", b));
    };
  }
  if (g.OffscreenCanvas) {
    const t = OffscreenCanvas.prototype.transferToImageBitmap;
    OffscreenCanvas.prototype.transferToImageBitmap = function () {
      return track("ImageBitmap", t.call(this));
    };
  }
  g.URL.createObjectURL = function (obj) {
    const url = real.createObjectURL(obj);
    created.ObjectURL++;
    urls.set(url, where());
    return url;
  };
  g.URL.revokeObjectURL = function (url) {
    urls.delete(url);
    return real.revokeObjectURL(url);
  };
  wrapCtor("Worker", { after: () => created.Worker++ });
  const dataGet = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data").get;
  const scanned = new WeakSet();
  Object.defineProperty(MessageEvent.prototype, "data", {
    configurable: true,
    enumerable: true,
    get() {
      const value = dataGet.call(this);
      if (!scanned.has(this)) {
        scanned.add(this);
        try {
          scan(value, 0);
        } catch {}
      }
      return value;
    },
  });

  g.__leaks = {
    real,
    report() {
      sweep();
      const out = { scope, created, live: {}, traces: {} };
      for (const k of kinds) out.live[k] = live[k].size;
      out.live.ObjectURL = urls.size;
      if (trace) {
        const count = (key) => (out.traces[key] = (out.traces[key] ?? 0) + 1);
        for (const k of kinds)
          for (const obj of live[k]) count(k + " @ " + (stacks.get(obj) ?? "?"));
        for (const [, s] of urls) count("ObjectURL @ " + s);
      }
      return JSON.stringify(out);
    },
  };
}

/** In-page helpers the bench evaluates; kept as source so the page needs nothing installed. */
function pageHelpers(BLACK, THUMB_DIFF) {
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
    [...document.querySelectorAll('button[aria-label^="Export"], button[aria-label="Save"]')].find(
      (b) => b.getAttribute("aria-label") !== "Export format" && visible(b),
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
    return Boolean(button) && !button.disabled && loading().length === 0;
  };
  /** Max luma over a w x h sample of a drawable, or -1 when nothing was drawn there. */
  const luma = (source, sx, sy, sw, sh) => {
    const c = document.createElement("canvas");
    c.width = 32;
    c.height = 32;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(source, sx, sy, sw, sh, 0, 0, 32, 32);
    const d = ctx.getImageData(0, 0, 32, 32).data;
    let max = -1;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 128) continue;
      max = Math.max(max, 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
    }
    return max;
  };
  const filmstrip = () =>
    [...document.querySelectorAll("canvas[aria-hidden=true]")].find(
      (c) => visible(c) && c.width > 0 && c.height > 0 && c.getBoundingClientRect().width > 200,
    );
  window.__bench = {
    visible,
    label,
    exportButton,
    ready,
    loading,
    home: () => [...document.querySelectorAll('button[aria-label="Choose file"]')].some(visible),
    time: () => document.querySelector("video")?.currentTime ?? null,
    messages: () =>
      [...document.querySelectorAll("[role=alert], [role=alertdialog]")]
        .filter(visible)
        .map((el) => (el.innerText || el.textContent || "").trim().replace(/\s+/g, " "))
        .filter((t) => t.length > 0),
    /**
     * Every column of the filmstrip drawn and every eighth of it not black: "ok", or what is
     * wrong. Tiles cover their slots edge to edge, so a run of undrawn columns is a missing tile.
     */
    filmstrip: () => {
      const c = filmstrip();
      if (!c) return "no filmstrip";
      const ctx = c.getContext("2d", { willReadFrequently: true });
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      const gaps = [];
      let gap = -1;
      for (let x = 0; x <= c.width; x++) {
        let drawn = x === c.width;
        for (let y = 0; !drawn && y < c.height; y++) drawn = d[(y * c.width + x) * 4 + 3] >= 128;
        if (!drawn && gap < 0) gap = x;
        if (drawn && gap >= 0) {
          if (x - gap > 1) gaps.push("gap " + gap + "-" + x + "/" + c.width);
          gap = -1;
        }
      }
      if (gaps.length > 0) return gaps.join(",");
      const slots = 8;
      const bad = [];
      for (let i = 0; i < slots; i++) {
        const x = Math.floor(((i + 0.5) / slots) * c.width);
        const m = luma(c, Math.max(0, x - 2), 0, 4, c.height);
        if (m < 0) bad.push(i + ":empty");
        else if (m < BLACK) bad.push(i + ":black");
      }
      return bad.length === 0 ? "ok" : bad.join(",");
    },
    /** Home's recent-project thumbnails that are black. */
    blackThumbnails: () =>
      [...document.querySelectorAll("img")]
        .filter(
          (img) =>
            visible(img) && img.complete && img.naturalWidth > 0 && img.src.startsWith("data:"),
        )
        .filter((img) => luma(img, 0, 0, img.naturalWidth, img.naturalHeight) < BLACK).length,
    thumbnails: () =>
      [...document.querySelectorAll("img")].filter(
        (img) => visible(img) && img.src.startsWith("data:"),
      ).length,
    /** The project saved last (its IndexedDB header), or null when none can be read. */
    newestProject: () =>
      new Promise((resolve) => {
        const open = indexedDB.open("edit-here-db");
        open.onerror = () => resolve(null);
        open.onsuccess = () => {
          const db = open.result;
          const rows = [];
          let request;
          try {
            request = db.transaction("projects", "readonly").objectStore("projects").openCursor();
          } catch {
            db.close();
            resolve(null);
            return;
          }
          request.onerror = () => {
            db.close();
            resolve(null);
          };
          request.onsuccess = () => {
            const cursor = request.result;
            if (cursor !== null) {
              rows.push({ ...cursor.value, id: String(cursor.key) });
              cursor.continue();
              return;
            }
            db.close();
            const newest = rows.toSorted((a, b) => b.updatedAt - a.updatedAt)[0];
            resolve(
              newest === undefined
                ? null
                : { id: newest.id, fileName: newest.fileName, thumbnail: newest.thumbnail ?? null },
            );
          };
        };
      }),
    /** "ok" when the project saved last is a new one for this file with a picture as its thumbnail. */
    projectThumbnail: async (name, previousId) => {
      const project = await window.__bench.newestProject();
      if (project === null) return "no saved project";
      if (project.id === previousId) return "no new saved project";
      if (project.fileName !== name) return "the newest saved project is " + project.fileName;
      if (project.thumbnail === null) return "no thumbnail";
      const img = new Image();
      img.src = project.thumbnail;
      try {
        await img.decode();
      } catch {
        return "broken thumbnail";
      }
      if (luma(img, 0, 0, img.naturalWidth, img.naturalHeight) < BLACK) return "black thumbnail";
      // Home lists newest first, so its first card must be this project, showing that picture.
      const card = document.querySelector(
        "[aria-labelledby='recent-heading'] button[aria-label^='Open ']",
      );
      if (card === null || !visible(card)) return "Home shows no recent card";
      if (!card.getAttribute("aria-label").startsWith("Open " + name + ", "))
        return "Home's first card is " + card.getAttribute("aria-label");
      const shown = card.querySelector("img");
      if (shown === null || shown.src !== project.thumbnail) return "Home shows no thumbnail";
      if (!visible(shown) || !shown.checkVisibility({ opacityProperty: true }))
        return "Home's thumbnail is hidden";
      if (!shown.complete || shown.naturalWidth === 0 || shown.naturalHeight === 0)
        return "Home's thumbnail hasn't loaded";
      if (luma(shown, 0, 0, shown.naturalWidth, shown.naturalHeight) < BLACK)
        return "Home shows a black thumbnail";
      return "ok";
    },
    /**
     * Where Home's first thumbnail paints its picture (the img box less object-contain's bars), in
     * viewport pixels, with its source; or what keeps it from being on screen.
     */
    thumbnailBox: () => {
      const img = document.querySelector(
        "[aria-labelledby='recent-heading'] button[aria-label^='Open '] img",
      );
      if (img === null || img.naturalWidth === 0 || img.naturalHeight === 0)
        return "Home shows no thumbnail";
      const r = img.getBoundingClientRect();
      const scale = Math.min(r.width / img.naturalWidth, r.height / img.naturalHeight);
      const width = Math.floor(img.naturalWidth * scale);
      const height = Math.floor(img.naturalHeight * scale);
      const x = Math.ceil(r.x + (r.width - width) / 2);
      const y = Math.ceil(r.y + (r.height - height) / 2);
      if (width < 8 || height < 8) return "Home's thumbnail is " + width + "x" + height;
      if (x < 0 || y < 0 || x + width > innerWidth || y + height > innerHeight)
        return "Home's thumbnail is off screen";
      return { x: x + scrollX, y: y + scrollY, width, height, src: img.src };
    },
    /**
     * "ok" when a screenshot of thumbnailBox() shows the thumbnail's picture: not black, not
     * flatter than the picture, and close to it over a 16 x 16 grid of cell averages.
     */
    shownThumbnail: async (shot, src) => {
      const load = async (url) => {
        const img = new Image();
        img.src = url;
        await img.decode();
        return img;
      };
      let screen;
      let picture;
      try {
        screen = await load(shot);
        picture = await load(src);
      } catch {
        return "unreadable screenshot";
      }
      const w = screen.naturalWidth;
      const h = screen.naturalHeight;
      const pixels = (source) => {
        const c = document.createElement("canvas");
        c.width = w;
        c.height = h;
        const ctx = c.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(source, 0, 0, w, h);
        return ctx.getImageData(0, 0, w, h).data;
      };
      const s = pixels(screen);
      const p = pixels(picture);
      const GRID = 16;
      const cells = [];
      for (let gy = 0; gy < GRID; gy++) {
        for (let gx = 0; gx < GRID; gx++) {
          const sum = [0, 0, 0, 0, 0, 0];
          let n = 0;
          for (let y = Math.floor((gy * h) / GRID); y < Math.floor(((gy + 1) * h) / GRID); y++) {
            for (let x = Math.floor((gx * w) / GRID); x < Math.floor(((gx + 1) * w) / GRID); x++) {
              const i = (y * w + x) * 4;
              // Transparent parts of the picture show the card behind them; compare only the rest.
              if (p[i + 3] < 250) continue;
              for (let k = 0; k < 3; k++) {
                sum[k] += s[i + k];
                sum[3 + k] += p[i + k];
              }
              n++;
            }
          }
          if (n > 0) cells.push(sum.map((v) => v / n));
        }
      }
      if (cells.length < GRID * 2) return "thumbnail has too few opaque cells to compare";
      const lumaOf = (c, o) => 0.299 * c[o] + 0.587 * c[o + 1] + 0.114 * c[o + 2];
      const spread = (o) => {
        const l = cells.map((c) => lumaOf(c, o));
        const mean = l.reduce((a, b) => a + b, 0) / l.length;
        return Math.sqrt(l.reduce((a, b) => a + (b - mean) ** 2, 0) / l.length);
      };
      const shownMax = Math.max(...cells.map((c) => lumaOf(c, 0)));
      const diff =
        cells.reduce(
          (a, c) =>
            a + (Math.abs(c[0] - c[3]) + Math.abs(c[1] - c[4]) + Math.abs(c[2] - c[5])) / 3,
          0,
        ) / cells.length;
      const shownSpread = spread(0);
      const pictureSpread = spread(3);
      const stats =
        " (diff " +
        diff.toFixed(1) +
        ", spread " +
        shownSpread.toFixed(1) +
        " vs " +
        pictureSpread.toFixed(1) +
        ")";
      if (shownMax < BLACK) return "Home's thumbnail is black on screen" + stats;
      if (pictureSpread >= 6 && shownSpread < pictureSpread / 2)
        return "Home's thumbnail is blank on screen" + stats;
      if (diff > THUMB_DIFF) return "Home's thumbnail on screen isn't its picture" + stats;
      return "ok";
    },
    stageCenter: () => {
      const els = [...document.querySelectorAll("canvas, img")].filter(visible);
      let best = null;
      for (const el of els) {
        const r = el.getBoundingClientRect();
        if (best === null || r.width * r.height > best.width * best.height) best = r;
      }
      return best === null
        ? null
        : {
            x: best.x + best.width / 2,
            y: best.y + best.height / 2,
            w: best.width,
            h: best.height,
          };
    },
  };
}

/** Captures clipboard images in the page, using functions the shim does not count. */
function clipboardHook(BLACK) {
  const g = self;
  if (g.__clips || !g.navigator.clipboard?.write) return;
  const clips = [];
  g.__clips = clips;
  const clipboard = g.navigator.clipboard;
  const realWrite = clipboard.write.bind(clipboard);
  clipboard.write = async (items) => {
    const result = await realWrite(items);
    for (const item of items) {
      for (const type of item.types) {
        if (!type.startsWith("image/")) continue;
        const blob = await item.getType(type);
        const bitmap = await g.__leaks.real.createImageBitmap(blob);
        const canvas = document.createElement("canvas");
        canvas.width = 32;
        canvas.height = 32;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(bitmap, 0, 0, 32, 32);
        bitmap.close();
        const d = ctx.getImageData(0, 0, 32, 32).data;
        let max = 0;
        for (let i = 0; i < d.length; i += 4)
          if (d[i + 3] >= 128)
            max = Math.max(max, 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
        clips.push({ type, black: max < BLACK });
      }
    }
    return result;
  };
}
/* eslint-enable */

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

const waitFor = async (predicate, ms) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > end) return null;
    await sleep(100);
  }
};

const MAGIC = {
  png: (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  jpg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  jpeg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  webp: (b) =>
    b.subarray(0, 4).toString("latin1") === "RIFF" &&
    b.subarray(8, 12).toString("latin1") === "WEBP",
  mp4: (b) => b.subarray(4, 8).toString("latin1") === "ftyp",
  // Matroska shares the EBML signature; WebM names itself in the header's DocType.
  webm: (b) =>
    b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) &&
    b.subarray(0, 64).includes(Buffer.from("webm")),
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

/** The channel count of each audio track in a file, in stream order. */
function audioTracks(file) {
  const out = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "a",
      "-show_entries",
      "stream=channels",
      "-of",
      "csv=p=0",
      file,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map(Number);
}

/** The audio tracks of a fixture, by path relative to bench/fixtures. */
const sourceAudio = (() => {
  const known = new Map();
  return (file) => {
    if (!known.has(file)) known.set(file, audioTracks(path.join(fixtureRoot, file)));
    return known.get(file);
  };
})();

const hasAudio = (file) => sourceAudio(file).length > 0;

/**
 * Frames of an exported file whose every sampled pixel is black once composited onto black (so a
 * transparent image counts as black), and how many were decoded.
 */
function blackFrames(file) {
  const out = execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      file,
      "-map",
      "0:v:0",
      "-vf",
      "format=gbrap,premultiply=inplace=1,scale=64:36,signalstats,metadata=print:key=lavfi.signalstats.YMAX:file=-",
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
  );
  const maxes = [...out.matchAll(/YMAX=(\d+)/g)].map((m) => Number(m[1]));
  return { frames: maxes.length, black: maxes.filter((y) => y < BLACK_LUMA).length };
}

const KEYS = {
  "]": { key: "]", code: "BracketRight", windowsVirtualKeyCode: 221, text: "]" },
  f: { key: "f", code: "KeyF", windowsVirtualKeyCode: 70, text: "f" },
  r: { key: "r", code: "KeyR", windowsVirtualKeyCode: 82, text: "r" },
  o: { key: "o", code: "KeyO", windowsVirtualKeyCode: 79, text: "o" },
  m: { key: "m", code: "KeyM", windowsVirtualKeyCode: 77, text: "m" },
  5: { key: "5", code: "Digit5", windowsVirtualKeyCode: 53, text: "5" },
  1: { key: "1", code: "Digit1", windowsVirtualKeyCode: 49, text: "1" },
  " ": { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
};

/** Small deterministic generator (mulberry32). */
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Each lane's files and actions: the corpus shuffled per lane and cycled, actions in turn. */
function plan(files, total, seed) {
  const lanes = [];
  const counters = { image: 0, video: 0 };
  for (let lane = 0; lane < LANES; lane++) {
    const random = rng(seed * 1000 + lane);
    const jobs = [];
    const count = Math.floor(total / LANES) + (lane < total % LANES ? 1 : 0);
    let deck = [];
    while (jobs.length < count) {
      if (deck.length === 0) {
        deck = [...files];
        for (let i = deck.length - 1; i > 0; i--) {
          const j = Math.floor(random() * (i + 1));
          [deck[i], deck[j]] = [deck[j], deck[i]];
        }
      }
      const file = deck.shift();
      const kind = VIDEO.test(file) ? "video" : "image";
      const action = ACTIONS[kind][(counters[kind]++ + lane) % ACTIONS[kind].length];
      jobs.push({ file, kind, action, steps: 3 + Math.floor(random() * 12) });
    }
    lanes.push(jobs);
  }
  return lanes;
}

/** Page expression for the first visible element matching selector whose label matches pattern. */
const byText = (selector, pattern) =>
  "[...document.querySelectorAll(" +
  JSON.stringify(selector) +
  ")].find((el) => window.__bench.visible(el) && " +
  pattern.toString() +
  ".test(window.__bench.label(el)))";

// ---------------------------------------------------------------------------
// One lane: one page that works through its files

async function runLane(env, lane, jobs) {
  const { browser, origin, scratch, trace } = env;
  const cleanup = [];
  const sessions = new Map();
  const pausedOnce = new Set();
  const state = { downloads: [], choosers: 0, lastChooser: null, shimFailures: 0 };
  /** Worker sessions, so one that never paused for the shim counts as unmeasured. */
  const attachedWorkers = new Set();
  const rows = [];
  const { browserContextId } = await browser.send("Target.createBrowserContext", {
    disposeOnDetach: true,
  });
  cleanup.push(() =>
    browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {}),
  );
  const downloadDir = path.join(scratch, "downloads", env.name + "-" + lane);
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
  sessions.set(sessionId, "page");

  const off = browser.on(async (method, params, sid) => {
    try {
      if (method === "Browser.downloadWillBegin" && params.frameId === targetId) {
        state.downloads.push({
          guid: params.guid,
          name: params.suggestedFilename,
          done: false,
          seen: false,
        });
      } else if (method === "Browser.downloadProgress" && params.state === "completed") {
        const d = state.downloads.find((x) => x.guid === params.guid);
        if (d) d.done = true;
      }
      if (!sessions.has(sid)) return;
      if (method === "Fetch.requestPaused") {
        const url = params.request.url;
        if (!url.startsWith(origin) && !url.startsWith("blob:") && !url.startsWith("data:"))
          return await browser.send(
            "Fetch.failRequest",
            { requestId: params.requestId, errorReason: "BlockedByClient" },
            sid,
          );
        if (url.startsWith(origin) && new URL(url).pathname === "/sw.js")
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
      if (method === "Debugger.paused" && !pausedOnce.has(sid)) {
        pausedOnce.add(sid);
        const frame = params.callFrames?.[0]?.callFrameId;
        const install = shimScript({ scope: "worker", trace });
        const installed = await (
          frame !== undefined
            ? browser.send(
                "Debugger.evaluateOnCallFrame",
                { callFrameId: frame, expression: install },
                sid,
              )
            : browser.send("Runtime.evaluate", { expression: install }, sid)
        ).catch(() => null);
        if (installed === null || installed.exceptionDetails !== undefined) state.shimFailures++;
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
        const settled = await withTimeout(Promise.allSettled(calls), 5_000, "worker attach").catch(
          () => null,
        );
        if (type === "worker" || type === "shared_worker") {
          attachedWorkers.add(child);
          if (settled === null || settled.slice(2, 4).some((s) => s.status === "rejected"))
            state.shimFailures++;
        }
      }
      if (method === "Target.detachedFromTarget" && params.sessionId)
        sessions.delete(params.sessionId);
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
  const HELPERS =
    "(" + pageHelpers.toString() + ")(" + BLACK_LUMA + ", " + THUMB_DIFF + ");";
  const bench = (call) => evaluate(HELPERS + ";window.__bench." + call);
  const press = async (name) => {
    const { text, ...up } = KEYS[name];
    await send("Input.dispatchKeyEvent", { type: "keyDown", ...up, ...(text ? { text } : {}) });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...up });
  };
  const mouse = (type, x, y, extra = {}) =>
    send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, ...extra });
  const clickAt = async (x, y) => {
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await mouse("mousePressed", x, y);
    await mouse("mouseReleased", x, y);
  };
  const click = async (expression, what) => {
    const point = await evaluate(
      "(() => { const el = (" +
        expression +
        "); if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()",
    );
    if (point === null) throw new Error("no " + what + " to click");
    await clickAt(point.x, point.y);
  };
  const clips = async () => await evaluate("JSON.stringify(self.__clips ?? [])").then(JSON.parse);
  /** Runs expression in the page and every live worker. */
  const everywhere = async (expression) => {
    const out = [];
    for (const [sid, type] of sessions) {
      const result = await withTimeout(
        browser.send("Runtime.evaluate", { expression, returnByValue: true }, sid),
        5_000,
        "evaluate",
      ).catch(() => null);
      out.push({ type, value: result?.result?.value });
    }
    return out;
  };
  const gc = async () => {
    for (const [sid] of sessions)
      await browser.send("HeapProfiler.collectGarbage", {}, sid).catch(() => {});
  };
  const heapMb = async () => {
    for (let i = 0; i < 3; i++) {
      await gc();
      await sleep(300);
    }
    const { usedSize } = await send("Runtime.getHeapUsage");
    return usedSize / (1024 * 1024);
  };

  /** Waits for the next export or copy and checks it; returns null when it is fine. */
  const output = async (job, before) => {
    const got = await waitFor(async () => {
      const fresh = state.downloads.filter((d) => !d.seen);
      if (fresh.some((d) => d.done)) return { download: fresh.find((d) => d.done) };
      const c = await clips();
      if (c.length > before.clips) return { clip: c[c.length - 1] };
      return null;
    }, EXPORT_MS);
    if (got === null) {
      const msgs = await bench("messages()").catch(() => []);
      return "no output" + (msgs.length ? ": " + msgs[0].slice(0, 100) : "");
    }
    // A browser that can't encode MP4's audio gets WebM in its place for a source with sound.
    const want =
      job.action === "copy" || job.action === "frame"
        ? []
        : job.kind === "image"
          ? [job.action === "draw" ? "png" : job.action]
          : job.action === "webm"
            ? ["webm"]
            : hasAudio(job.file)
              ? ["mp4", "webm"]
              : ["mp4"];
    if (got.clip) {
      if (want.length > 0) return "expected a " + want[0] + " download, got a clipboard image";
      return got.clip.black ? "black clipboard image" : null;
    }
    const d = got.download;
    d.seen = true;
    if (want.length === 0) return "expected a clipboard image, got " + d.name;
    const gotExt = path.extname(d.name).slice(1).toLowerCase().replace(/^jpg$/, "jpeg");
    if (!want.includes(gotExt))
      return "expected a " + want.join(" or ") + " download, got " + d.name;
    const file = path.join(downloadDir, d.guid);
    if (!existsSync(file)) return "download missing";
    const bytes = readFileSync(file);
    const ext = path.extname(d.name).slice(1).toLowerCase();
    if (bytes.length === 0 || MAGIC[ext]?.(bytes) !== true) return "invalid " + ext + " download";
    const { frames, black } = blackFrames(file);
    const audio = job.kind === "video" ? audioTracks(file) : [];
    rmSync(file, { force: true });
    if (frames === 0) return "export has no decodable frames";
    if (black > 0) return black + " of " + frames + " exported frames black or transparent";
    if (job.kind === "video") {
      // "play" mutes every clip, and an export with every clip muted writes no audio track.
      const expected = job.action === "play" ? [] : sourceAudio(job.file).slice(0, 1);
      if (audio.join(",") !== expected.join(","))
        return "audio tracks (channels): expected [" + expected + "], got [" + audio + "]";
    }
    return null;
  };

  /** "ok" when the saved project passes the DOM checks and Home's screenshot shows it. */
  const thumbnailOnScreen = async (check) => {
    const saved = await bench(check);
    if (saved !== "ok") return saved;
    const box = await bench("thumbnailBox()");
    if (typeof box === "string") return box;
    const { data } = await withTimeout(
      send("Page.captureScreenshot", {
        format: "png",
        clip: { x: box.x, y: box.y, width: box.width, height: box.height, scale: 1 },
      }),
      10_000,
      "screenshot",
    );
    return await bench(
      "shownThumbnail(" +
        JSON.stringify("data:image/png;base64," + data) +
        ", " +
        JSON.stringify(box.src) +
        ")",
    );
  };

  const runJob = async (job) => {
    const previous = (await bench("newestProject()").catch(() => null))?.id ?? null;
    // Open.
    const choosers = state.choosers;
    await click(
      "document.querySelector('button[aria-label=\"Choose file\"]')",
      "Choose file button",
    );
    if (!(await waitFor(async () => state.choosers > choosers, 5_000)))
      throw new Error("no file chooser opened");
    await send("DOM.setFileInputFiles", {
      files: [path.join(fixtureRoot, job.file)],
      backendNodeId: state.lastChooser.backendNodeId,
    });
    if (!(await waitFor(() => bench("ready()").catch(() => false), OPEN_MS)))
      throw new Error("editor never became ready");
    await sleep(300);
    const before = { clips: (await clips()).length };

    // Edit, then export or copy.
    const menu = () =>
      click("document.querySelector('button[aria-label=\"Export format\"]')", "Export format menu");
    if (job.kind === "image") {
      if (job.action === "draw") {
        await press("5");
        await sleep(200);
        const c = await bench("stageCenter()");
        if (c === null) throw new Error("no stage to draw on");
        await mouse("mousePressed", c.x - c.w / 6, c.y - c.h / 6);
        for (let i = 1; i <= 5; i++)
          await send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: c.x - c.w / 6 + (i * c.w) / 15,
            y: c.y - c.h / 6 + (i * c.h) / 15,
            button: "left",
            buttons: 1,
          });
        await mouse("mouseReleased", c.x + c.w / 6, c.y + c.h / 6);
        await sleep(200);
        await press("1");
      } else {
        await press("]");
        await sleep(150);
        await press("f");
      }
      await sleep(500);
      if (!(await waitFor(() => bench("ready()"), 15_000)))
        throw new Error("not ready after the edits");
      if (job.action === "copy") await click(byText("button", /^Copy image$/), "Copy button");
      else {
        await menu();
        await sleep(300);
        const format = job.action === "draw" ? "png" : job.action;
        await click(
          byText(
            "[role=menuitem], [role=menuitemradio]",
            new RegExp("^Export .*" + (format === "jpeg" ? "jpe?g" : format), "i"),
          ),
          "Export " + format,
        );
      }
    } else {
      const strip = await waitFor(
        async () => ((await bench("filmstrip()")) === "ok" ? "ok" : null),
        FILMSTRIP_MS,
      );
      if (strip === null) return "filmstrip: " + (await bench("filmstrip()"));
      for (let i = 0; i < job.steps; i++) {
        await press("ArrowRight");
        await sleep(40);
      }
      await sleep(300);
      if (job.action === "mp4") await press("r");
      else if (job.action === "webm") await press("f");
      else if (job.action === "trim") await press("o");
      else if (job.action === "play") {
        await press(" ");
        await sleep(900);
        await press(" ");
        await sleep(200);
        await press("m");
      }
      await sleep(500);
      if (!(await waitFor(() => bench("ready()"), 15_000)))
        throw new Error("not ready after the edits");
      await menu();
      await sleep(300);
      if (job.action === "frame")
        await click(byText("[role=menuitem]", /^Copy frame/), "Copy frame item");
      else {
        await click(
          byText("[role=menuitemradio], [role=menuitem]", job.action === "webm" ? /webm/i : /mp4/i),
          "format",
        );
        await sleep(300);
        await click("window.__bench.exportButton()", "Export button");
      }
    }
    const problem = await output(job, before);
    if (problem !== null) return problem;
    await waitFor(() => bench("ready()"), 15_000);

    // Close.
    await click(
      "[...document.querySelectorAll('button[aria-label=\"Close file\"]')].find((b) => window.__bench.visible(b))",
      "Close file button",
    );
    if (!(await waitFor(() => bench("home()").catch(() => false), 15_000)))
      throw new Error("Home never came back after Close");
    const check =
      "projectThumbnail(" +
      JSON.stringify(path.basename(job.file)) +
      ", " +
      JSON.stringify(previous) +
      ")";
    // The DOM checks are quick pre-checks; the screenshot decides what Home really shows.
    let seen = "not checked";
    const thumb = await waitFor(async () => {
      seen = await thumbnailOnScreen(check).catch(String);
      return seen === "ok" ? "ok" : null;
    }, 15_000);
    if (thumb === null) return "saved project: " + seen;
    await sleep(200);
    return null;
  };

  let baseline = null;
  let cold = null;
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
      source:
        shimScript({ scope: "page", trace }) +
        "(" +
        clipboardHook.toString() +
        ")(" +
        BLACK_LUMA +
        ");",
    });
    await send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });
    await send("Page.navigate", { url: origin + "/" });
    if (!(await waitFor(() => bench("home()").catch(() => false), 30_000)))
      throw new Error("Home never loaded");
    await sleep(1_000);
    cold = await heapMb();

    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i];
      const started = Date.now();
      let detail;
      try {
        detail = await withTimeout(runJob(job), FILE_TIMEOUT_MS, job.file);
      } catch (cause) {
        detail = cause instanceof Error ? cause.message.split("\n")[0] : String(cause);
      }
      const row = {
        lane,
        i,
        file: job.file,
        action: job.action,
        ok: detail === null,
        detail,
        ms: Date.now() - started,
      };
      rows.push(row);
      if (!row.ok) {
        console.warn(
          "FAIL  " +
            env.name +
            " lane " +
            lane +
            " #" +
            i +
            " " +
            job.file +
            " " +
            job.action +
            "  [" +
            detail +
            "]",
        );
        // Get back to Home for the next file.
        await click(
          "[...document.querySelectorAll('button[aria-label=\"Close file\"]')].find((b) => window.__bench.visible(b))",
          "Close",
        ).catch(() => {});
        await press("Escape").catch(() => {});
        await waitFor(() => bench("home()").catch(() => false), 10_000);
      }
      if (i === WARMUP - 1) baseline = await heapMb();
    }

    await sleep(env.settle);
    const thumbs = await bench("thumbnails()").catch(() => 0);
    const blackThumbs = await bench("blackThumbnails()").catch(() => 0);
    const end = await heapMb();
    const answers = await everywhere("self.__leaks ? self.__leaks.report() : undefined");
    const reports = answers
      .filter((r) => typeof r.value === "string")
      .map((r) => ({ type: r.type, ...JSON.parse(r.value) }));
    // The bench serves no sw.js, so a service worker never runs a script to count.
    const unmeasured = answers
      .filter((r) => typeof r.value !== "string" && r.type !== "service_worker")
      .map((r) => r.type);
    if (!reports.some((r) => r.type === "page")) unmeasured.push("page");
    const { targetInfos } = await browser.send("Target.getTargets");
    const workerUrls = targetInfos
      .filter(
        (t) =>
          t.browserContextId === browserContextId &&
          (t.type === "worker" || t.type === "shared_worker"),
      )
      .map((t) => t.url.replace(origin, "") || t.title);
    return {
      lane,
      rows,
      reports,
      unmeasured,
      shimFailures:
        state.shimFailures + [...attachedWorkers].filter((sid) => !pausedOnce.has(sid)).length,
      workers: workerUrls.length,
      workerUrls,
      thumbs,
      blackThumbs,
      heap: { cold, baseline, end },
    };
  } finally {
    for (const fn of cleanup.toReversed()) await fn();
  }
}

// ---------------------------------------------------------------------------

const arg = (name) =>
  process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null;

async function runSet(env, name, fixtures, total, seed) {
  const lanes = plan(Object.keys(fixtures), total, seed);
  const results = await Promise.all(
    lanes.map((jobs, lane) =>
      runLane({ ...env, name }, lane, jobs).catch((cause) => ({
        lane,
        rows: [],
        error: cause instanceof Error ? cause.message.split("\n")[0] : String(cause),
        reports: [],
        unmeasured: [],
        shimFailures: 0,
        workers: 0,
        thumbs: 0,
        blackThumbs: 0,
        heap: null,
      })),
    ),
  );
  const live = { VideoFrame: 0, AudioData: 0, ImageBitmap: 0, Codec: 0, ObjectURL: 0, Worker: 0 };
  const created = {
    VideoFrame: 0,
    AudioData: 0,
    ImageBitmap: 0,
    Codec: 0,
    ObjectURL: 0,
    Worker: 0,
  };
  const traces = {};
  let failed = 0;
  let ran = 0;
  const failures = [];
  const deltas = [];
  for (const r of results) {
    if (r.error) failures.push("lane " + r.lane + ": " + r.error);
    for (const row of r.rows) {
      ran++;
      if (!row.ok) {
        failed++;
        failures.push(row.file + " " + row.action + ": " + row.detail);
      }
    }
    for (const type of r.unmeasured) {
      failed++;
      failures.push("lane " + r.lane + ": a " + type + " gave no handle counts");
    }
    if (r.shimFailures > 0) {
      failed += r.shimFailures;
      failures.push(
        "lane " + r.lane + ": counting shim failed in " + r.shimFailures + " worker(s)",
      );
    }
    if (r.blackThumbs > 0) {
      failed += r.blackThumbs;
      failures.push("lane " + r.lane + ": " + r.blackThumbs + " black Home thumbnails");
    }
    live.Worker += r.workers;
    for (const u of r.workerUrls ?? [])
      traces["page Worker @ " + u] = (traces["page Worker @ " + u] ?? 0) + 1;
    for (const rep of r.reports) {
      for (const [k, n] of Object.entries(rep.live)) live[k] += n;
      for (const [k, n] of Object.entries(rep.created)) created[k] += n;
      for (const [k, n] of Object.entries(rep.traces ?? {}))
        traces[rep.scope + " " + k] = (traces[rep.scope + " " + k] ?? 0) + n;
    }
    if (r.heap?.baseline != null && r.heap?.end != null) deltas.push(r.heap.end - r.heap.baseline);
  }
  failed += total - ran;
  const handles = Object.values(live).reduce((a, b) => a + b, 0);
  const heapDelta = deltas.length ? deltas.reduce((a, b) => a + b, 0) / deltas.length : null;
  return {
    name,
    total,
    ran,
    failed,
    failures,
    live,
    created,
    handles,
    heapDelta,
    deltas,
    traces,
    results,
  };
}

async function main() {
  const jsonOut = arg("--json");
  const holdout = process.argv.includes("--holdout");
  const trace = process.argv.includes("--trace");
  for (const name of ["--files", "--settle"])
    if (arg(name) !== null && !/^\d+$/.test(arg(name)))
      throw new Error(name + " must be a whole number, got " + JSON.stringify(arg(name)));
  const settle = arg("--settle") === null ? SETTLE_MS : Number(arg("--settle"));
  const total =
    arg("--files") === null ? (holdout ? HOLDOUT_FILES : FILES) : Number(arg("--files"));
  if (total < 1) throw new Error("--files must be at least 1");
  const chromePath = findChrome();
  if (chromePath === null)
    throw new Error(
      "No Chromium found. Set CHROME_PATH or install Playwright's " + PINNED_BUILD + ".",
    );
  const fixtures = holdout ? HOLDOUT_FIXTURES : FIXTURES;

  const blindReasons = [];
  for (const [name, sha] of Object.entries(fixtures)) {
    const file = path.join(fixtureRoot, name);
    if (!existsSync(file)) {
      blindReasons.push("fixture " + name + " missing");
      continue;
    }
    const got = createHash("sha256").update(readFileSync(file)).digest("hex");
    if (sha !== null && got !== sha)
      blindReasons.push("fixture " + name + " changed (" + got.slice(0, 12) + ")");
  }
  if (Object.keys(FIXTURES).some((f) => f in HOLDOUT_FIXTURES))
    blindReasons.push("holdout overlaps the main set");
  const prefix = holdout ? "HOLDOUT_" : "";
  const partial = total !== (holdout ? HOLDOUT_FILES : FILES) || settle !== SETTLE_MS;

  const scratch = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), "leaks-"));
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
      "--js-flags=--expose-gc",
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
  if (browserVersion !== PINNED_VERSION && !process.env.CHROME_PATH)
    blindReasons.push("found " + browserVersion + ", not the pinned " + PINNED_VERSION);

  if (blindReasons.length > 0) {
    console.warn("The bench can't see a working app: " + blindReasons.join("; "));
    process.stdout.write(prefix + "SCORE " + total * FAIL_WEIGHT + " (BLIND)\n");
    return 2;
  }

  const env = { browser, origin, scratch, trace, settle };
  const r = await runSet(env, holdout ? "holdout" : "main", fixtures, total, holdout ? 2 : 1);
  const score = r.handles + r.failed * FAIL_WEIGHT;
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ browser: browserVersion, ...r }, null, 2));
  for (const f of r.failures.slice(0, 40)) console.warn("fail: " + f);
  if (trace)
    for (const [k, n] of Object.entries(r.traces)
      .toSorted((a, b) => b[1] - a[1])
      .slice(0, 40))
      console.warn(String(n).padStart(5) + "  " + k);
  console.warn(
    "\n" +
      browserVersion +
      ": " +
      r.ran +
      "/" +
      r.total +
      " files, " +
      r.failed +
      " failed; live " +
      JSON.stringify(r.live) +
      "; created " +
      JSON.stringify(r.created) +
      "; heap deltas " +
      r.deltas.map((d) => d.toFixed(2)).join(" ") +
      " MB",
  );
  process.stdout.write(prefix + "LIVE " + r.handles + "\n");
  process.stdout.write(prefix + "FAILED " + r.failed + "\n");
  process.stdout.write(
    prefix + "HEAP_DELTA_MB " + (r.heapDelta === null ? "NaN" : r.heapDelta.toFixed(2)) + "\n",
  );
  process.stdout.write(prefix + "SCORE " + score + (partial ? " (PARTIAL)" : "") + "\n");
  return 0;
}

withTimeout(main(), TOTAL_TIMEOUT_MS, "Bench").then(
  (code) => process.exit(code),
  (cause) => {
    console.error(cause instanceof Error ? cause.stack : cause);
    process.exit(2);
  },
);
