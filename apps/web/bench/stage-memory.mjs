#!/usr/bin/env node
/**
 * Stage memory bench: at 1:1 the image stage keeps its canvases within FULL_DETAIL_CANVAS_BUDGET,
 * including while it switches between the preview and full-resolution pixels.
 *
 *   node apps/web/bench/stage-memory.mjs [--dist <dir>]
 *
 * A pinned headless Chromium drives the production build over the DevTools protocol at a device
 * pixel ratio of 1. A script that runs before the app tracks every page canvas and
 * OffscreenCanvas the main thread creates, through weak references, and the area each one holds
 * (4 bytes a pixel). Two numbers are read after each step:
 *
 *   - reachable: the canvases still reachable after a forced garbage collection;
 *   - peak: the most held at once during the step, counting canvases that are unreachable but
 *     not yet collected (an emptied canvas counts 0), so a store dropped without being emptied
 *     still counts until the collector runs.
 *
 * Cases:
 *   pen-undo     a transparent, unframed 4000×4000 PNG at 1:1: draw the first pen stroke (over
 *                the budget, so the preview), undo it (back to full pixels), then wait for the
 *                painter's release timer. Every peak and reachable total stays within the budget,
 *                and the stage ends on full pixels.
 *   layer-cross  a 3000×1000 image with a layer at 1:1, dragged in one gesture so the
 *                composition grows to 6000×1000 and then, straight across, to 3000×2000. No
 *                canvas grows past the largest composition the gesture passes through (a canvas
 *                grown per side to hold both would be 6000×2000), and the stage stays on full
 *                pixels.
 *
 * Prints one PASS or FAIL line per check and exits 1 on any FAIL.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { resolveServedPath, servedFileInside } from "./serve-path.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const webRoot = path.resolve(here, "..");

const PINNED_BUILD = "chromium_headless_shell-1255";
const BUDGET = 128 * 1024 * 1024;
const LOAD_MS = 60_000;
const TOTAL_TIMEOUT_MS = 10 * 60_000;
const MIB = 1024 * 1024;

// ---------------------------------------------------------------------------
// Fixtures

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

const pngChunk = (type, body) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  const tb = Buffer.concat([Buffer.from(type, "latin1"), body]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(tb));
  return Buffer.concat([len, tb, crc]);
};

/** An RGBA PNG of `width`×`height` whose pixel at (x, y) is `pixel(x, y)`. */
function png(width, height, pixel) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = pixel(x, y);
      const i = row + 1 + x * 4;
      raw[i] = r;
      raw[i + 1] = g;
      raw[i + 2] = b;
      raw[i + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 1 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const card = (x, y) => [(x * 7) & 255, (y * 5) & 255, ((x + y) * 3) & 255, x % 64 < 32 ? 255 : 96];

const FIXTURES = new Map([
  ["clear", png(4000, 4000, card)],
  ["strip", png(3000, 1000, card)],
  ["layer", png(160, 110, (x, y) => [40, 120 + (x & 63), 200 - (y & 63), 255])],
]);

// ---------------------------------------------------------------------------
// Documents

const FRAME_OFF = {
  enabled: false,
  preset: "dusk",
  customMode: "gradient",
  customColor: "#6366f1",
  customColorEnd: "#ec4899",
  customAngle: 135,
  padding: 38,
  radius: 10,
  shadow: true,
};

const doc = (over = {}) => ({
  tool: "select",
  crop: { x: 0, y: 0, width: 1, height: 1 },
  rotation: 0,
  flipX: false,
  redactions: [],
  selectedRedactionId: null,
  redactionStyle: "pixelate",
  annotations: [],
  selectedAnnotationId: null,
  annotationStyle: { color: "#ff3b30", size: 0.005 },
  frame: FRAME_OFF,
  transparent: true,
  exportFormat: "image/png",
  ...over,
});

const KEYS = {
  p: { key: "p", code: "KeyP", windowsVirtualKeyCode: 80, text: "p" },
  "Mod+z": { key: "z", code: "KeyZ", windowsVirtualKeyCode: 90, modifiers: 2 },
  "Mod+1": { key: "1", code: "Digit1", windowsVirtualKeyCode: 49, modifiers: 2 },
};

// ---------------------------------------------------------------------------
// In-page instrumentation and helpers

/* eslint-disable */
function instrument() {
  const live = new Set();
  let peak = 0;
  let biggest = 0;
  const total = () => {
    let sum = 0;
    for (const ref of live) {
      const canvas = ref.deref();
      if (canvas === undefined) live.delete(ref);
      else sum += canvas.width * canvas.height * 4;
    }
    return sum;
  };
  const note = (canvas) => {
    const sum = total();
    if (sum > peak) peak = sum;
    const area = canvas.width * canvas.height;
    if (area > biggest) biggest = area;
  };
  const track = (canvas) => {
    live.add(new WeakRef(canvas));
    note(canvas);
  };
  for (const proto of [HTMLCanvasElement.prototype, OffscreenCanvas.prototype]) {
    for (const key of ["width", "height"]) {
      const d = Object.getOwnPropertyDescriptor(proto, key);
      Object.defineProperty(proto, key, {
        ...d,
        set(value) {
          d.set.call(this, value);
          note(this);
        },
      });
    }
  }
  const Offscreen = OffscreenCanvas;
  window.OffscreenCanvas = class extends Offscreen {
    constructor(width, height) {
      super(width, height);
      track(this);
    }
  };
  const createElement = Document.prototype.createElement;
  Document.prototype.createElement = function (name, options) {
    const el = createElement.call(this, name, options);
    if (String(name).toLowerCase() === "canvas") track(el);
    return el;
  };
  window.__stageMemory = {
    sample: () => ({ reachable: total(), peak, biggest }),
    reset: () => {
      peak = total();
      biggest = 0;
      return true;
    },
    stage: () => {
      const el = document.querySelector("canvas[role=img]");
      if (el === null) return null;
      const r = el.getBoundingClientRect();
      return { width: el.width, height: el.height, x: r.x, y: r.y, w: r.width, h: r.height };
    },
    ready: () => {
      const visible = [...document.querySelectorAll("button")].some(
        (b) =>
          /^Export\b/.test((b.getAttribute("aria-label") || b.textContent || "").trim()) &&
          !b.disabled,
      );
      const busy = [...document.querySelectorAll('[aria-busy="true"]')].length > 0;
      return visible && !busy && document.querySelector("canvas[role=img]") !== null;
    },
    zoom: () => {
      const bar = document.querySelector('[role=toolbar][aria-label="Zoom"]');
      const m = bar && /(\d+)%/.exec(bar.textContent || "");
      return m ? Number(m[1]) : null;
    },
  };
}

async function seedProject(record) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open("edit-here-db", 2);
    req.onupgradeneeded = () => {
      for (const name of ["projects", "blobs", "pointers"])
        if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const fetchBlob = async (name) => {
    const res = await fetch("/__fixture/" + name);
    if (!res.ok) throw new Error("fixture " + name + ": " + res.status);
    return new Blob([await res.arrayBuffer()], { type: "image/png" });
  };
  const file = await fetchBlob(record.src);
  const extras = [];
  for (const extra of record.extras) extras.push({ ...extra, blob: await fetchBlob(extra.src) });
  const tx = db.transaction(["projects", "blobs", "pointers"], "readwrite");
  const id = record.id;
  tx.objectStore("blobs").put(file, id + ":file");
  const extraTokens = {};
  for (const e of extras) {
    tx.objectStore("blobs").put(
      { id: e.id, name: e.name, type: "image/png", blob: e.blob },
      id + ":extra:" + e.id,
    );
    extraTokens[e.id] = "token-" + e.id;
  }
  tx.objectStore("projects").put(
    {
      id,
      meta: { id, name: record.name, mimeType: "image/png", size: file.size, kind: "image" },
      fileName: record.name,
      fileType: "image/png",
      state: record.state,
      extraFileIds: extras.map((e) => e.id),
      fileToken: "token-file",
      extraTokens,
      thumbnail: null,
      updatedAt: Date.now(),
      writeId: "seed",
    },
    id,
  );
  tx.objectStore("pointers").put(id, "active");
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  return true;
}
/* eslint-enable */

// ---------------------------------------------------------------------------
// Plumbing

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : (process.argv[i + 1] ?? null);
};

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
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id === undefined) return;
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
    close: () => socket.close(),
  };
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

const BLANK = "<!doctype html><meta charset=utf-8><title>blank</title>";
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".json": "application/json",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
};

function staticServer(dist) {
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/__blank")
      return res
        .writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
        .end(BLANK);
    if (url.pathname.startsWith("/__fixture/")) {
      const bytes = FIXTURES.get(url.pathname.slice("/__fixture/".length));
      if (bytes === undefined) return res.writeHead(404).end();
      return res
        .writeHead(200, { "content-type": "image/png", "cache-control": "no-store" })
        .end(bytes);
    }
    if (url.pathname === "/sw.js") return res.writeHead(404).end();
    let file = resolveServedPath(dist, url.pathname);
    if (file === null) return res.writeHead(403).end();
    if (existsSync(file) && statSync(file).isDirectory()) file = path.join(file, "index.html");
    if (!existsSync(file)) {
      if (path.extname(url.pathname) === "") file = path.join(dist, "index.html");
      else return res.writeHead(404).end();
    }
    if (!servedFileInside(dist, file)) return res.writeHead(403).end();
    res.writeHead(200, {
      "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
      "cache-control": "no-store",
    });
    res.end(readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// ---------------------------------------------------------------------------
// Cases

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok });
  process.stdout.write((ok ? "PASS " : "FAIL ") + name + "  " + detail + "\n");
};
const mib = (bytes) => (bytes / MIB).toFixed(2) + " MiB";

async function openCase(env, { id, src, state, extras, viewport }) {
  const { browser, origin } = env;
  const { browserContextId } = await browser.send("Target.createBrowserContext", {
    disposeOnDetach: true,
  });
  const { targetId } = await browser.send("Target.createTarget", {
    url: "about:blank",
    browserContextId,
  });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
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
  const page = (call) => evaluate("window.__stageMemory." + call);
  const press = async (name) => {
    const { text, modifiers, ...rest } = KEYS[name];
    const m = modifiers ? { modifiers } : {};
    await send("Input.dispatchKeyEvent", {
      type: text ? "keyDown" : "rawKeyDown",
      ...rest,
      ...m,
      ...(text ? { text } : {}),
    });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...rest, ...m });
    await sleep(150);
  };
  const mouse = (type, x, y, buttons) =>
    send("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: "left",
      buttons,
      clickCount: 1,
      pointerType: "mouse",
    });
  /** Presses at the first point, moves through the rest in steps and releases at the last. */
  const drag = async (points) => {
    const [first, ...rest] = points;
    await mouse("mouseMoved", first[0], first[1], 0);
    await mouse("mousePressed", first[0], first[1], 1);
    let at = first;
    for (const next of rest) {
      for (let i = 1; i <= 12; i++) {
        await mouse(
          "mouseMoved",
          at[0] + ((next[0] - at[0]) * i) / 12,
          at[1] + ((next[1] - at[1]) * i) / 12,
          1,
        );
        await sleep(16);
      }
      at = next;
    }
    await mouse("mouseReleased", at[0], at[1], 0);
    await mouse("mouseMoved", 2, viewport.height - 2, 0);
    await sleep(300);
  };
  /** Collects garbage, reads the step's numbers and starts the next step's peak. */
  const sample = async () => {
    await send("HeapProfiler.collectGarbage");
    const numbers = await page("sample()");
    await page("reset()");
    return numbers;
  };

  await send("Page.enable");
  await send("Runtime.enable");
  await send("HeapProfiler.enable");
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await send("Emulation.setDeviceMetricsOverride", {
    ...viewport,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await send("Page.navigate", { url: origin + "/__blank" });
  const blankReady = () =>
    evaluate("document.title === 'blank' && document.readyState === 'complete'").catch(() => false);
  if (!(await waitFor(blankReady, 10_000))) throw new Error(id + ": blank page never loaded");
  await evaluate(
    "(" +
      seedProject.toString() +
      ")(" +
      JSON.stringify({ id, name: src + ".png", src, state, extras }) +
      ")",
  );
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: "(" + instrument.toString() + ")();",
  });
  await send("Page.navigate", { url: origin + "/" });
  if (!(await waitFor(() => page("ready()").catch(() => false), LOAD_MS)))
    throw new Error(id + ": editor not ready");
  await evaluate("document.fonts.ready.then(() => true)");
  await sleep(700);
  for (let i = 0; i < 3 && (await page("zoom()")) !== 100; i++) {
    await press("Mod+1");
    await sleep(800);
  }
  if ((await page("zoom()")) !== 100) throw new Error(id + ": zoom never reached 100%");
  await sleep(300);
  const dispose = () =>
    browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {});
  return { page, press, drag, sample, dispose };
}

async function penUndo(env) {
  const s = await openCase(env, {
    id: "stage-memory-pen-undo",
    src: "clear",
    state: doc(),
    extras: [],
    viewport: { width: 1600, height: 1300 },
  });
  try {
    const steps = [];
    steps.push(["1:1", await s.sample(), await s.page("stage()")]);
    await s.press("p");
    const stage = await s.page("stage()");
    const y = stage.y + Math.min(stage.h, 1300) * 0.4;
    await s.drag([
      [stage.x + 200, y],
      [stage.x + 900, y + 120],
    ]);
    steps.push(["stroke", await s.sample(), await s.page("stage()")]);
    await s.press("Mod+z");
    await sleep(300);
    steps.push(["undo", await s.sample(), await s.page("stage()")]);
    await sleep(2500);
    steps.push(["undo+2.5s", await s.sample(), await s.page("stage()")]);
    for (const [name, n, canvas] of steps) {
      check(
        "pen-undo " + name,
        n.peak <= BUDGET && n.reachable <= BUDGET,
        "peak " +
          mib(n.peak) +
          ", reachable " +
          mib(n.reachable) +
          ", stage " +
          canvas.width +
          "x" +
          canvas.height,
      );
    }
    const end = steps[steps.length - 1][2];
    check(
      "pen-undo full pixels after undo",
      end.width === 4000 && end.height === 4000,
      "stage " + end.width + "x" + end.height,
    );
  } finally {
    await s.dispose();
  }
}

async function layerCross(env) {
  // A 1000×1000 layer over the right third of a 3000×1000 image.
  const layer = {
    id: "l1",
    kind: "image",
    assetId: "asset-layer",
    rect: { x: 2 / 3, y: 0, width: 1 / 3, height: 1 },
    naturalWidth: 160,
    naturalHeight: 110,
    radius: 0,
  };
  const s = await openCase(env, {
    id: "stage-memory-layer-cross",
    src: "strip",
    state: doc({ annotations: [layer] }),
    extras: [{ id: "asset-layer", name: "layer.png", src: "layer" }],
    viewport: { width: 8000, height: 3200 },
  });
  try {
    const before = await s.page("stage()");
    await s.sample();
    const from = [before.x + (before.w * 5) / 6, before.y + before.h / 2];
    const route = [from, [from[0] + 3000, from[1]], [from[0], from[1] + 1000]];
    // The composition at each pointer position the drag passes through (12 steps a leg).
    let reached = 0;
    for (let leg = 1; leg < route.length; leg++) {
      for (let i = 1; i <= 12; i++) {
        const x = route[leg - 1][0] + ((route[leg][0] - route[leg - 1][0]) * i) / 12 - from[0];
        const y = route[leg - 1][1] + ((route[leg][1] - route[leg - 1][1]) * i) / 12 - from[1];
        reached = Math.max(reached, (3000 + Math.ceil(x) + 1) * (1000 + Math.ceil(y) + 1));
      }
    }
    await s.drag(route);
    const n = await s.sample();
    const after = await s.page("stage()");
    check(
      "layer-cross full pixels",
      before.width === 3000 && after.width === 3000 && after.height === 2000,
      "stage " + before.width + "x" + before.height + " -> " + after.width + "x" + after.height,
    );
    check(
      "layer-cross largest canvas",
      n.biggest <= reached,
      "largest " + n.biggest + " px, largest composition " + reached + " px; peak " + mib(n.peak),
    );
  } finally {
    await s.dispose();
  }
}

async function main() {
  const chromePath = findChrome();
  if (chromePath === null)
    throw new Error("No pinned Chromium (" + PINNED_BUILD + "). Set CHROME_PATH.");
  const scratch = mkdtempSync(path.join(process.env.TMPDIR ?? tmpdir(), "stage-memory-"));
  const cleanup = [() => rmSync(scratch, { recursive: true, force: true })];
  try {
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
    const server = await staticServer(path.resolve(dist));
    cleanup.push(() => server.close());
    const chrome = spawn(
      chromePath,
      [
        "--headless",
        "--no-sandbox",
        "--no-first-run",
        "--remote-debugging-port=0",
        "--force-color-profile=srgb",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        "--user-data-dir=" + path.join(scratch, "profile"),
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    cleanup.push(() => chrome.kill("SIGKILL"));
    const wsUrl = await new Promise((resolve, reject) => {
      let log = "";
      chrome.stderr.on("data", (chunk) => {
        log += chunk;
        const match = /DevTools listening on (ws:\/\/[^ \n]+)/.exec(log);
        if (match) resolve(match[1]);
      });
      chrome.on("exit", (code) => reject(new Error("Chromium exited with " + code + ": " + log)));
    });
    const browser = cdp(wsUrl);
    await browser.opened;
    cleanup.push(() => browser.close());
    const env = { browser, origin: "http://127.0.0.1:" + server.address().port };
    await penUndo(env);
    await layerCross(env);
  } finally {
    for (const fn of cleanup.toReversed()) await fn();
  }
  const failed = results.filter((r) => !r.ok).length;
  process.stdout.write(
    "STAGE_MEMORY " + (failed === 0 ? "PASS" : "FAIL") + " " + failed + " failed\n",
  );
  process.exit(failed === 0 ? 0 : 1);
}

const timer = setTimeout(() => {
  process.stderr.write("stage-memory: timed out\n");
  process.exit(2);
}, TOTAL_TIMEOUT_MS);
timer.unref();
main().catch((error) => {
  process.stderr.write(String(error?.stack ?? error) + "\n");
  process.exit(2);
});
