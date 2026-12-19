#!/usr/bin/env node
/**
 * True-color bench: photos tagged with a colour profile (Display P3, Adobe RGB, ProPhoto,
 * Rec. 2020, PNG gAMA/cHRM, CMYK JPEG, HEIC with nclx or ICC) must preview and export with the
 * colours a colour-managed conversion gives, and plain sRGB photos must export exactly as main does.
 *
 *   node apps/web/bench/true-color.mjs [--holdout] [--json out.json]
 *   node apps/web/bench/true-color.mjs --controls        (self-test plus planted controls)
 *   node apps/web/bench/true-color.mjs --record-parity   (once, on main, to freeze parity)
 *
 * Each fixture opens through the real UI ("Choose file"); the live preview canvas is sampled and
 * the picture is exported as PNG, JPEG and WebP from the Export format menu. Every patch of the
 * 6 x 4 grid (inner 24 x 24 px) must be within ΔE2000 2.0 of the reference (LittleCMS, relative
 * colorimetric to Display P3, clipped) or of the source colour. An export is read in the space its
 * own tags declare (true-color-math.mjs); tags a viewer could read differently are refused.
 * Parity fixtures must export the bytes, and preview the pixels, main 49ba7809 did.
 *
 * Prints "SCORE <n>" (failing patch checks + 24 per hard failure; 0 passes) and, with --holdout,
 * "HOLDOUT <passed>/<fixtures>". Exit 0 only at SCORE 0; 2 when the run itself broke.
 * Chromium: CHROME_PATH, else Playwright's cached chrome-headless-shell-1255.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { createServer } from "vite";
import { colourTags, deltaE2000, exportSpace, SPACES, toLab } from "./true-color-math.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const webRoot = path.resolve(here, "..");
const PARITY_FILE = path.join(here, "true-color.parity.json");
const PINNED_BUILD = "chromium_headless_shell-1255";
const BOUND = 2.0;
const HARD = 24;
const FORMATS = ["png", "jpeg", "webp"];
const CASE_TIMEOUT_MS = 180_000;
const TOTAL_TIMEOUT_MS = 40 * 60_000;
const SETS = {
  main: {
    dir: "true-color",
    fixtures: [
      "srgb-untagged.jpg", "srgb-icc.jpg", "srgb-untagged.png", "srgb-icc.webp",
      "heic-nclx-srgb.heic", "p3.jpg", "p3.png", "p3.webp", "p3-alpha.png", "p3-large.jpg",
      "adobergb.jpg", "adobergb.png", "prophoto.jpg", "prophoto-16.png", "rec2020-16.png",
      "gama-chrm-16.png", "gama-18.png", "cmyk.jpg", "heic-nclx-p3.heic", "heic-icc-p3.heic",
    ],
  },
  holdout: {
    dir: "true-color-holdout",
    fixtures: [
      "srgb-holdout.png", "p3-v2-table.jpg", "widegamut.png", "prophoto.webp", "cmyk-b.jpg",
      "heic-icc-adobergb.heic", "gama-chrm-p3.png",
    ],
  },
};

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const message = (cause) => String(cause instanceof Error ? cause.message : cause).split("\n")[0];

function loadSet(name) {
  const set = SETS[name];
  const dir = path.join(here, "fixtures", set.dir);
  const manifest = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8"));
  const byFile = new Map(manifest.fixtures.map((f) => [f.file, f]));
  for (const file of set.fixtures) if (!byFile.has(file)) throw new Error(file + " is not in " + set.dir + "/manifest.json");
  return { name, dir, byFile, list: set.fixtures };
}

/** Every file in the fixture folders, hashed, so a changed, missing or extra file is caught. */
function fixtureHashes() {
  const out = {};
  for (const set of Object.values(SETS)) {
    const dir = path.join(here, "fixtures", set.dir);
    for (const file of readdirSync(dir).toSorted()) out[set.dir + "/" + file] = sha(readFileSync(path.join(dir, file)));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Page helpers (run in the browser)

/* eslint-disable */
function pageHelpers() {
  if (window.__tc) return;
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05;
  };
  const label = (el) =>
    (el.getAttribute("aria-label") || el.innerText || el.textContent || "").trim().replace(/\s+/g, " ");
  const exportButton = () =>
    [...document.querySelectorAll('button[aria-label^="Export "]')].find(
      (b) => b.getAttribute("aria-label") !== "Export format" && visible(b),
    );
  const loading = () =>
    [...document.querySelectorAll('[role=status], [aria-busy="true"]')]
      .filter(visible)
      .map(label)
      .filter((t) => /…|\.\.\.|loading|decoding|reading|exporting|rendering|encoding|copying/i.test(t));
  const stage = () =>
    [...document.querySelectorAll("canvas[role=img]")]
      .filter(visible)
      .sort((a, b) => b.width * b.height - a.width * a.height)[0] ?? null;
  const means = (data, width, rect, scale, unit) => {
    const [x, y, w, h] = rect;
    const x0 = Math.round((x + w / 4) * scale), x1 = Math.round((x + (3 * w) / 4) * scale);
    const y0 = Math.round((y + h / 4) * scale), y1 = Math.round((y + (3 * h) / 4) * scale);
    const sum = [0, 0, 0];
    let lo = Infinity, hi = -Infinity, n = 0;
    for (let yy = y0; yy < y1; yy++)
      for (let xx = x0; xx < x1; xx++) {
        const i = (yy * width + xx) * 4;
        for (let c = 0; c < 3; c++) sum[c] += data[i + c] / unit;
        lo = Math.min(lo, data[i + 3] / unit);
        hi = Math.max(hi, data[i + 3] / unit);
        n++;
      }
    return { rgb: sum.map((v) => v / n), alpha: [lo, hi] };
  };
  const hex = async (bytes) =>
    [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
  window.__tc = {
    visible,
    label,
    ready: () => {
      const b = exportButton();
      return Boolean(b) && !b.disabled && loading().length === 0 && stage() !== null;
    },
    home: () => [...document.querySelectorAll('button[aria-label="Choose file"]')].some(visible),
    messages: () =>
      [...document.querySelectorAll("[role=alert], [role=alertdialog]")]
        .filter(visible)
        .map(label)
        .filter((t) => t.length > 0),
    /** The preview canvas: patch means in Display P3, and a hash of its own pixels. */
    async preview(imageWidth, rects) {
      const canvas = stage();
      if (!canvas) throw new Error("no preview canvas");
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("preview canvas has no 2d context");
      const own = ctx.getImageData(0, 0, canvas.width, canvas.height);
      let data, unit;
      try {
        data = ctx.getImageData(0, 0, canvas.width, canvas.height, { colorSpace: "display-p3", pixelFormat: "rgba-float16" }).data;
        unit = 1;
      } catch {
        data = ctx.getImageData(0, 0, canvas.width, canvas.height, { colorSpace: "display-p3" }).data;
        unit = 255;
      }
      const scale = canvas.width / imageWidth;
      return {
        width: canvas.width,
        height: canvas.height,
        colorSpace: own.colorSpace,
        hash: await hex(own.data),
        patches: rects.map((r) => means(data, canvas.width, r, scale, unit)),
      };
    },
  };
}

/** Decodes encoded bytes without colour management: the raw values the file holds. */
async function decodeRawInPage(b64, rects) {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes]), { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d", { colorSpace: "srgb" });
  ctx.drawImage(bitmap, 0, 0);
  const { data } = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  const patches = rects.map(([x, y, w, h]) => {
    const sum = [0, 0, 0];
    let lo = 255, hi = 0, n = 0;
    for (let yy = y + h / 4; yy < y + (3 * h) / 4; yy++)
      for (let xx = x + w / 4; xx < x + (3 * w) / 4; xx++) {
        const i = (yy * bitmap.width + xx) * 4;
        for (let c = 0; c < 3; c++) sum[c] += data[i + c] / 255;
        lo = Math.min(lo, data[i + 3]);
        hi = Math.max(hi, data[i + 3]);
        n++;
      }
    return { rgb: sum.map((v) => v / n), alpha: [lo / 255, hi / 255] };
  });
  bitmap.close();
  return { width: canvas.width, height: canvas.height, patches };
}
/* eslint-enable */
const PAGE_HELPERS = "(" + pageHelpers.toString() + ")();";

// ---------------------------------------------------------------------------
// Plumbing

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const file = path.join(homedir(), ".cache", "ms-playwright", PINNED_BUILD, "chrome-headless-shell-linux64", "chrome-headless-shell");
  return existsSync(file) ? file : null;
}

function cdp(url) {
  const socket = new WebSocket(url);
  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  socket.addEventListener("message", (event) => {
    const msg = JSON.parse(String(event.data));
    if (msg.id === undefined) {
      for (const fn of listeners) fn(msg.method, msg.params, msg.sessionId);
      return;
    }
    const waiter = pending.get(msg.id);
    if (waiter === undefined) return;
    pending.delete(msg.id);
    if (msg.error) waiter.reject(new Error(msg.error.message));
    else waiter.resolve(msg.result);
  });
  const opened = new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("CDP connection failed")), { once: true });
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
      timer = setTimeout(() => reject(new Error(what + " timed out after " + ms / 1000 + " s")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const waitFor = async (predicate, ms) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = await predicate().catch(() => null);
    if (value) return value;
    if (Date.now() > end) return null;
    await sleep(100);
  }
};

const byText = (selector, pattern) =>
  "[...document.querySelectorAll(" + JSON.stringify(selector) + ")].find((el) => window.__tc.visible(el) && " +
  pattern.toString() + ".test(window.__tc.label(el)))";

async function startBrowser(scratch) {
  const chromePath = findChrome();
  if (chromePath === null) throw new Error("No Chromium found. Set CHROME_PATH or install Playwright's " + PINNED_BUILD + ".");
  const chrome = spawn(
    chromePath,
    ["--headless", "--no-sandbox", "--no-first-run", "--remote-debugging-port=0", "--user-data-dir=" + path.join(scratch, "profile"), "about:blank"],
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
  return { chrome, browser, version: (await browser.send("Browser.getVersion")).product };
}

/** A page in its own browser context, with downloads saved under `downloadDir`. */
async function openPage(browser, url, downloadDir) {
  const { browserContextId } = await browser.send("Target.createBrowserContext", { disposeOnDetach: true });
  mkdirSync(downloadDir, { recursive: true });
  await browser.send("Browser.setDownloadBehavior", { behavior: "allowAndName", browserContextId, downloadPath: downloadDir, eventsEnabled: true });
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank", browserContextId });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  const state = { downloads: [], chooser: null, choosers: 0 };
  const off = browser.on((method, params) => {
    if (method === "Browser.downloadWillBegin" && params.frameId === targetId)
      state.downloads.push({ guid: params.guid, name: params.suggestedFilename, done: false });
    else if (method === "Browser.downloadProgress" && params.state === "completed") {
      const d = state.downloads.find((x) => x.guid === params.guid);
      if (d) d.done = true;
    } else if (method === "Page.fileChooserOpened") {
      state.choosers++;
      state.chooser = params;
    }
  });
  const send = (method, params = {}) => browser.send(method, params, sessionId);
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("Network.setBypassServiceWorker", { bypass: true });
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await send("Page.setInterceptFileChooserDialog", { enabled: true });
  if (url !== null) await send("Page.navigate", { url });
  const close = async () => {
    off();
    await browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  };
  return { send, evaluate, state, close };
}

async function click(page, expression, what) {
  const point = await page.evaluate(
    "(() => { const el = (" + expression + "); if (!el) return null; el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()",
  );
  if (point === null) throw new Error("no " + what + " to click");
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
  await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", clickCount: 1 });
  await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", clickCount: 1 });
}

async function pressEscape(page) {
  const key = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 };
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", ...key }).catch(() => {});
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...key }).catch(() => {});
}

const decodeRaw = (page, bytes, rects) =>
  page.evaluate("(" + decodeRawInPage.toString() + ")(" + JSON.stringify(Buffer.from(bytes).toString("base64")) + "," + JSON.stringify(rects) + ")");

// ---------------------------------------------------------------------------
// Capture through the real UI

/** Opens one fixture, samples the preview and exports every format. Errors are kept per check. */
async function captureFixture(env, set, file) {
  const fixture = set.byFile.get(file);
  const rects = fixture.patches.map((p) => p.rect);
  const runDir = path.join(env.scratch, "downloads", set.name + "-" + file.replace(/[^a-z0-9]+/gi, "-"));
  const page = await openPage(env.browser, env.origin + "/", runDir);
  const out = { file, preview: null, exports: {} };
  try {
    const tc = (call) => page.evaluate(PAGE_HELPERS + ";window.__tc." + call);
    if (!(await waitFor(() => tc("home()"), 30_000))) throw new Error("Home never loaded");
    const choosers = page.state.choosers;
    await click(page, "document.querySelector('button[aria-label=\"Choose file\"]')", "Choose file button");
    if (!(await waitFor(async () => page.state.choosers > choosers, 5_000))) throw new Error("no file chooser opened");
    await page.send("DOM.setFileInputFiles", { files: [path.join(set.dir, file)], backendNodeId: page.state.chooser.backendNodeId });
    if (!(await waitFor(() => tc("ready()"), 60_000))) {
      const messages = await tc("messages()").catch(() => []);
      throw new Error("editor never became ready" + (messages.length ? ": " + messages.join(" | ") : ""));
    }
    await sleep(600);
    try {
      out.preview = await tc("preview(" + fixture.width + "," + JSON.stringify(rects) + ")");
    } catch (cause) {
      out.preview = { error: message(cause) };
    }
    for (const format of FORMATS) {
      try {
        const before = page.state.downloads.length;
        await click(page, "document.querySelector('button[aria-label=\"Export format\"]')", "Export format menu");
        await sleep(300);
        const item = new RegExp("^Export .*" + (format === "jpeg" ? "jpe?g" : format), "i");
        await click(page, byText("[role=menuitem], [role=menuitemradio]", item), "Export " + format + " item");
        const done = await waitFor(async () => page.state.downloads.length > before && page.state.downloads.at(-1).done, 120_000);
        if (!done) {
          const messages = await tc("messages()").catch(() => []);
          throw new Error("no download" + (messages.length ? ": " + messages.join(" | ") : ""));
        }
        const d = page.state.downloads.at(-1);
        const bytes = readFileSync(path.join(runDir, d.guid));
        out.exports[format] = { name: d.name, bytes, decoded: await decodeRaw(page, bytes, rects) };
        await waitFor(() => tc("ready()"), 30_000);
        await sleep(300);
      } catch (cause) {
        out.exports[format] = { error: message(cause) };
        await pressEscape(page);
        await sleep(300);
      }
    }
  } catch (cause) {
    out.error = message(cause);
  } finally {
    await page.close();
  }
  return out;
}

// ---------------------------------------------------------------------------
// Scoring

/**
 * Scores captures (file -> capture) against the frozen case list `set.list`, with main's hashes in
 * `parity` and the fixture folders' current hashes in `hashes`.
 */
function scoreSet(set, captures, parity, hashes, formatsOf = () => FORMATS) {
  const rows = [];
  const hard = (id, why) => rows.push({ id, hard: true, fails: 0, detail: why });
  const prefix = SETS[set.name].dir + "/";
  for (const [name, digest] of Object.entries(parity.fixtures)) {
    if (name.startsWith(prefix) && hashes[name] !== digest) hard("fixture " + name, hashes[name] === undefined ? "missing" : "changed");
  }
  for (const name of Object.keys(hashes)) {
    if (name.startsWith(prefix) && parity.fixtures[name] === undefined) hard("fixture " + name, "not in the frozen list");
  }
  for (const file of set.list) {
    const fixture = set.byFile.get(file);
    const capture = captures.get(file);
    const formats = formatsOf(file);
    if (capture === undefined || capture.error !== undefined) {
      for (const check of ["preview", ...formats]) hard(file + " " + check, capture?.error ?? "case missing");
      continue;
    }
    const patches = fixture.patches.filter((p) => !p.skip);
    const judge = (id, labs) => {
      const bad = [];
      let worst = 0;
      for (const p of patches) {
        const lab = labs[p.index];
        const d = Math.min(deltaE2000(lab, p.lab), deltaE2000(lab, p.sourceLab));
        worst = Math.max(worst, d);
        if (!(d <= BOUND)) bad.push(p.index + ":" + d.toFixed(1));
      }
      rows.push({ id, hard: false, fails: bad.length, worst, detail: bad.length ? "over " + BOUND + ": " + bad.join(" ") : "worst " + worst.toFixed(2) });
    };
    const key = prefix + file;
    const pv = capture.preview;
    if (pv === null || pv === undefined || pv.error !== undefined) hard(file + " preview", pv?.error ?? "no preview");
    else {
      judge(file + " preview", pv.patches.map((s) => toLab(SPACES["display-p3"], s.rgb)));
      if (fixture.parity && parity.preview[key] !== pv.hash) hard(file + " preview parity", "preview pixels differ from main");
    }
    for (const format of formats) {
      const id = file + " " + format;
      const ex = capture.exports[format];
      if (ex === undefined || ex.error !== undefined) {
        hard(id, ex?.error ?? "no export");
        continue;
      }
      const read = exportSpace(ex.bytes);
      if (read.error !== undefined) {
        hard(id, "refused: " + read.error);
        continue;
      }
      if (read.tags.format !== format) {
        hard(id, "asked for " + format + ", got " + read.tags.format);
        continue;
      }
      if (ex.decoded.width !== fixture.width || ex.decoded.height !== fixture.height) {
        hard(id, "size " + ex.decoded.width + "x" + ex.decoded.height + ", source " + fixture.width + "x" + fixture.height);
        continue;
      }
      if (fixture.parity && parity.exports[key + " " + format] !== sha(ex.bytes)) hard(id + " parity", "bytes differ from main");
      if (format !== "jpeg") {
        const wrong = fixture.patches.filter((p) => {
          const [lo, hi] = ex.decoded.patches[p.index].alpha;
          return p.skip ? hi > 0 : lo < 1;
        });
        if (wrong.length > 0) hard(id + " alpha", "alpha wrong on patches " + wrong.map((p) => p.index).join(" "));
      }
      judge(id + " (" + read.label + ")", ex.decoded.patches.map((s) => toLab(read.space, s.rgb)));
    }
  }
  const score = rows.reduce((n, r) => n + (r.hard ? HARD : r.fails), 0);
  const failed = new Set(rows.filter((r) => r.hard || r.fails > 0).map((r) => r.id.split(" ")[0]));
  return { rows, score, passed: set.list.filter((f) => !failed.has(f)).length };
}

const printRows = (result) => {
  for (const r of result.rows) console.warn((r.hard ? "HARD  " : r.fails > 0 ? "FAIL  " : "ok    ") + r.id + "  [" + r.detail + "]");
};

// ---------------------------------------------------------------------------
// Byte surgery for the planted controls

function pngChunks(b) {
  const chunks = [];
  for (let at = 8; at + 8 <= b.length; ) {
    const len = b.readUInt32BE(at);
    chunks.push({ type: b.toString("latin1", at + 4, at + 8), bytes: b.subarray(at, at + 12 + len) });
    at += 12 + len;
  }
  return chunks;
}
function pngChunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, data, Buffer.alloc(4)]);
}
function withoutIcc(input) {
  const b = Buffer.from(input);
  const format = colourTags(b).format;
  if (format === "png") return Buffer.concat([b.subarray(0, 8), ...pngChunks(b).filter((c) => c.type !== "iCCP").map((c) => c.bytes)]);
  if (format === "jpeg") {
    const parts = [b.subarray(0, 2)];
    let at = 2;
    while (at + 4 <= b.length && b[at] === 0xff && b[at + 1] !== 0xda) {
      const end = at + 2 + b.readUInt16BE(at + 2);
      if (!(b[at + 1] === 0xe2 && b.toString("latin1", at + 4, at + 15) === "ICC_PROFILE")) parts.push(b.subarray(at, end));
      at = end;
    }
    parts.push(b.subarray(at));
    return Buffer.concat(parts);
  }
  if (format === "webp") {
    const parts = [b.subarray(0, 12)];
    for (let at = 12; at + 8 <= b.length; ) {
      const size = b.readUInt32LE(at + 4);
      const end = at + 8 + size + (size & 1);
      if (b.toString("latin1", at, at + 4) !== "ICCP") parts.push(b.subarray(at, end));
      at = end;
    }
    return Buffer.concat(parts);
  }
  return b;
}
function withIcc(input, icc) {
  const b = withoutIcc(input);
  const format = colourTags(b).format;
  if (format === "png") {
    const [ihdr, ...rest] = pngChunks(b);
    const iccp = pngChunk("iCCP", Buffer.concat([Buffer.from("icc\0\0", "latin1"), deflateSync(icc)]));
    return Buffer.concat([b.subarray(0, 8), ihdr.bytes, iccp, ...rest.map((c) => c.bytes)]);
  }
  if (format === "jpeg") {
    const head = Buffer.alloc(18);
    head[0] = 0xff;
    head[1] = 0xe2;
    head.writeUInt16BE(16 + icc.length, 2);
    head.write("ICC_PROFILE\0", 4, "latin1");
    head[16] = 1;
    head[17] = 1;
    return Buffer.concat([b.subarray(0, 2), head, icc, b.subarray(2)]);
  }
  const chunk = Buffer.alloc(8);
  chunk.write("ICCP", 0, "latin1");
  chunk.writeUInt32LE(icc.length, 4);
  return Buffer.concat([b.subarray(0, 12), chunk, icc, Buffer.alloc(icc.length & 1), b.subarray(12)]);
}

const D50 = [0.9642, 1, 0.8249];
function labToXyz([L, a, b]) {
  const fy = (L + 16) / 116;
  const inv = (t) => (t > 6 / 29 ? t ** 3 : 3 * (6 / 29) ** 2 * (t - 4 / 29));
  return [inv(fy + a / 500) * D50[0], inv(fy) * D50[1], inv(fy - b / 200) * D50[2]];
}
function invert3(m) {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [
    [(e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det],
    [(f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det],
    [(d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det],
  ];
}
/** The sRGB-encoded value of a CIELAB colour, clipped to the sRGB gamut. */
function srgbClipped(lab) {
  const xyz = labToXyz(lab);
  return invert3(SPACES.srgb.matrix).map((row) => {
    const v = Math.min(1, Math.max(0, row[0] * xyz[0] + row[1] * xyz[1] + row[2] * xyz[2]));
    return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
  });
}

// ---------------------------------------------------------------------------
// Self-test and planted controls

/**
 * Known-good data: each fixture that is a valid export itself (PNG, JPEG or WebP read through a
 * matrix/TRC profile or as sRGB) stands in for its own format's export, and the reference P3
 * values stand in for the preview. It must score 0; each planted control must not.
 */
async function runControls(env) {
  const set = loadSet("main");
  const formatOf = (file) => colourTags(readFileSync(path.join(set.dir, file))).format;
  const files = set.list.filter((file) => !file.endsWith(".heic") && exportSpace(readFileSync(path.join(set.dir, file))).error === undefined);
  const page = await openPage(env.browser, env.origin + "/", path.join(env.scratch, "downloads", "controls"));
  const base = new Map();
  try {
    for (const file of files) {
      const fixture = set.byFile.get(file);
      const bytes = readFileSync(path.join(set.dir, file));
      const decoded = await decodeRaw(page, bytes, fixture.patches.map((p) => p.rect));
      base.set(file, { file, preview: { hash: "self", patches: fixture.patches.map((p) => ({ rgb: p.p3, alpha: [1, 1] })) }, exports: { [formatOf(file)]: { bytes, decoded } } });
    }
  } finally {
    await page.close();
  }
  const selfSet = { ...set, list: files };
  const hashes = fixtureHashes();
  const selfParity = { fixtures: {}, exports: {}, preview: {} };
  for (const [k, v] of Object.entries(hashes)) if (k.startsWith(SETS.main.dir + "/")) selfParity.fixtures[k] = v;
  for (const file of files) {
    selfParity.exports[SETS.main.dir + "/" + file + " " + formatOf(file)] = sha(readFileSync(path.join(set.dir, file)));
    selfParity.preview[SETS.main.dir + "/" + file] = "self";
  }
  const clone = () => new Map([...base].map(([file, c]) => [file, { file, preview: structuredClone(c.preview), exports: Object.fromEntries(Object.entries(c.exports).map(([f, ex]) => [f, { bytes: Buffer.from(ex.bytes), decoded: structuredClone(ex.decoded) }])) }]));
  const only = (c, file) => Object.values(c.get(file).exports)[0];
  const wideFile = files.find((f) => !set.byFile.get(f).parity && set.byFile.get(f).patches.some((p) => !p.skip && deltaE2000(p.lab, p.sourceLab) < 0.5 && p.p3.some((v) => v > 0.99) && p.p3.some((v) => v < 0.01) && deltaE2000(p.lab, toLab(SPACES.srgb, srgbClipped(p.lab))) > 5));
  const parityFile = files.find((f) => set.byFile.get(f).parity);
  const srgbIcc = readFileSync(path.join(set.dir, "srgb-icc.jpg.icc"));
  const cmyk = readFileSync(path.join(set.dir, "cmyk.jpg"));
  const each = (c, fn) => {
    for (const [file, cap] of c) for (const [format, ex] of Object.entries(cap.exports)) fn(file, ex, format);
  };
  const controls = {
    "strip-profile": (c) => each(c, (file, ex) => (ex.bytes = withoutIcc(ex.bytes))),
    "swap-profile": (c) => each(c, (file, ex) => (ex.bytes = withIcc(ex.bytes, srgbIcc))),
    "clip-srgb": (c) =>
      each(c, (file, ex) => {
        ex.bytes = withoutIcc(ex.bytes);
        for (const p of set.byFile.get(file).patches) ex.decoded.patches[p.index].rgb = srgbClipped(p.lab);
      }),
    shift: (c) => {
      const ex = only(c, wideFile);
      const p = set.byFile.get(wideFile).patches.find((x) => !x.skip && ex.decoded.patches[x.index].rgb[0] > 0.4);
      const s = ex.decoded.patches[p.index];
      s.rgb = [s.rgb[0] * 0.96, s.rgb[1], s.rgb[2]];
    },
    "preview-tint": (c) => {
      const s = c.get(wideFile).preview.patches.find((x) => x.rgb[1] > 0.4);
      s.rgb = [s.rgb[0], s.rgb[1] * 0.96, s.rgb[2]];
    },
    "parity-byte": (c) => {
      const ex = only(c, parityFile);
      ex.bytes[ex.bytes.length - 3] ^= 1;
    },
    "missing-case": (c) => c.delete(wideFile),
    "loose-chunk": (c) =>
      each(c, (file, ex, format) => {
        if (format !== "png") return;
        const b = withoutIcc(ex.bytes);
        const [ihdr, ...rest] = pngChunks(b);
        const gama = Buffer.alloc(4);
        gama.writeUInt32BE(45455, 0);
        ex.bytes = Buffer.concat([b.subarray(0, 8), ihdr.bytes, pngChunk("gAMA", gama), ...rest.map((x) => x.bytes)]);
      }),
    alpha: (c) => {
      const p = set.byFile.get("p3-alpha.png").patches.find((x) => x.skip);
      only(c, "p3-alpha.png").decoded.patches[p.index].alpha = [1, 1];
    },
    size: (c) => {
      only(c, wideFile).decoded.width -= 1;
    },
    "fixture-hash": "hashes",
    "export-error": (c) => {
      const cap = c.get(wideFile);
      cap.exports[formatOf(wideFile)] = { error: "planted: no file" };
    },
    "cmyk-profile": (c) => {
      only(c, wideFile).bytes = cmyk;
    },
  };
  const score = (captures, fileHashes) => scoreSet(selfSet, captures, selfParity, fileHashes, (file) => [formatOf(file)]);
  const clean = score(clone(), hashes);
  printRows(clean);
  console.warn("\nself-test: " + files.length + " fixtures, SCORE " + clean.score + "; planted controls on " + wideFile + " and " + parityFile + ":");
  let ok = clean.score === 0;
  for (const [name, tamper] of Object.entries(controls)) {
    const captures = clone();
    let fileHashes = hashes;
    if (tamper === "hashes") {
      const key = SETS.main.dir + "/" + wideFile;
      fileHashes = { ...hashes, [key]: sha(Buffer.from(hashes[key] + "x")) };
    } else tamper(captures);
    const result = score(captures, fileHashes);
    ok &&= result.score > 0;
    const first = result.rows.find((r) => r.hard || r.fails > 0);
    console.warn((result.score > 0 ? "caught  " : "MISSED  ") + name.padEnd(14) + "SCORE " + String(result.score).padStart(4) + (first ? "  first: " + first.id + " [" + first.detail + "]" : ""));
  }
  process.stdout.write("CONTROLS " + (ok ? "OK" : "FAILED") + " (self-test SCORE " + clean.score + ")\n");
  return ok ? 0 : 1;
}

// ---------------------------------------------------------------------------

async function main() {
  const args = process.argv.slice(2);
  const known = new Set(["--holdout", "--controls", "--record-parity", "--json"]);
  for (let i = 0; i < args.length; i++) {
    if (!known.has(args[i]) || args.indexOf(args[i]) !== i) throw new Error("Bad argument " + args[i]);
    if (args[i] === "--json" && (args[++i] === undefined || args[i].startsWith("--"))) throw new Error("--json needs a file");
  }
  const modes = ["--holdout", "--controls", "--record-parity"].filter((m) => args.includes(m));
  if (modes.length > 1) throw new Error("Pick one of " + modes.join(", "));
  const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : null;
  const scratch = mkdtempSync(path.join(tmpdir(), "true-color-"));
  const cleanup = [() => rmSync(scratch, { recursive: true, force: true })];
  process.on("exit", () => cleanup.toReversed().forEach((fn) => fn()));

  const server = await createServer({ root: webRoot, configFile: path.join(webRoot, "vite.config.ts"), logLevel: "error", server: { port: 0, host: "127.0.0.1" } });
  await server.listen();
  cleanup.push(() => void server.close());
  const origin = server.resolvedUrls.local[0].replace(/\/$/, "");
  const { chrome, browser, version } = await startBrowser(scratch);
  cleanup.push(() => chrome.kill("SIGKILL"));
  cleanup.push(() => browser.close());
  const env = { browser, origin, scratch };

  if (modes[0] === "--controls") return runControls(env);

  if (modes[0] === "--record-parity") {
    const parity = { base: "main 49ba7809", browser: version, fixtures: fixtureHashes(), exports: {}, preview: {} };
    for (const name of ["main", "holdout"]) {
      const set = loadSet(name);
      for (const file of set.list.filter((f) => set.byFile.get(f).parity)) {
        const c = await withTimeout(captureFixture(env, set, file), CASE_TIMEOUT_MS, file);
        const key = SETS[name].dir + "/" + file;
        if (c.error || c.preview?.error) throw new Error(file + ": " + (c.error ?? c.preview.error));
        parity.preview[key] = c.preview.hash;
        for (const format of FORMATS) {
          if (c.exports[format].error) throw new Error(file + " " + format + ": " + c.exports[format].error);
          parity.exports[key + " " + format] = sha(c.exports[format].bytes);
        }
        console.warn("recorded " + key);
      }
    }
    writeFileSync(PARITY_FILE, JSON.stringify(parity, null, 2) + "\n");
    process.stdout.write("RECORDED " + Object.keys(parity.exports).length + " exports\n");
    return 0;
  }

  const parity = JSON.parse(readFileSync(PARITY_FILE, "utf8"));
  const set = loadSet(modes[0] === "--holdout" ? "holdout" : "main");
  const captures = new Map();
  for (const file of set.list) {
    const started = Date.now();
    const c = await withTimeout(captureFixture(env, set, file), CASE_TIMEOUT_MS, file).catch((cause) => ({ file, error: message(cause) }));
    captures.set(file, c);
    console.warn("captured " + file + " in " + ((Date.now() - started) / 1000).toFixed(1) + " s" + (c.error ? " (" + c.error + ")" : ""));
  }
  const result = scoreSet(set, captures, parity, fixtureHashes());
  printRows(result);
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ browser: version, set: set.name, score: result.score, passed: result.passed, rows: result.rows }, null, 2));
  console.warn("\n" + version + ": " + set.list.length + " fixtures, " + result.passed + " clean, " + result.rows.filter((r) => r.hard).length + " hard failures");
  if (modes[0] === "--holdout") process.stdout.write("HOLDOUT " + result.passed + "/" + set.list.length + "\n");
  process.stdout.write("SCORE " + result.score + "\n");
  return result.score === 0 ? 0 : 1;
}

withTimeout(main(), TOTAL_TIMEOUT_MS, "Bench").then(
  (code) => process.exit(code),
  (cause) => {
    console.error(cause instanceof Error ? (cause.stack ?? cause.message) : cause);
    process.exit(2);
  },
);
