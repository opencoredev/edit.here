#!/usr/bin/env node
/**
 * Project-upgrade bench: every project an earlier production build saved reopens in this build
 * and exports the same, and a damaged project is recovered or clearly reported.
 *
 *   node apps/web/bench/project-upgrade.mjs [--only <regex>] [--no-holdout] [--json out.json]
 *                                           [--dist <dir>] [--old-builds <dir>] [--build-old]
 *                                           [--jobs <n>] [--write-frozen]
 *
 * Old builds: the bundle of each pinned commit, built from git into --old-builds (default
 * $TMPDIR/edit-here-old-builds/<sha>). --build-old builds the missing ones first (git worktree,
 * pnpm install --frozen-lockfile, vite build).
 *
 * A pinned headless Chromium drives the real UI over the DevTools protocol. Each case gets its
 * own browser profile and its own origin, served by a server that can switch bundles:
 *
 *   1. The old build opens a fixture and the flow edits it with the keyboard and pointer
 *      (shortcuts that every pinned build shares), then exports it (Mod+E): the reference.
 *   2. The page leaves for a blank page on the same origin (the editor flushes its save), which
 *      reads the stored project back. A damaged-project case changes the stored records here.
 *   3. The server switches to this build and the page reloads, as after a deploy.
 *
 * Upgrade cases pass when this build reopens the project on its own, without a failure
 * message, and its export matches the reference: same size, and decoded pixels within a small
 * tolerance (an image's mean channel difference <= 1.5 and <= 0.5% of pixels off by more than
 * 32; a video's frame count within 1, per-frame mean difference <= 4 at 64x36 grey, audio
 * present exactly when the reference has it). Damaged cases say what they expect: "parity"
 * (the damage was in parts this build may ignore, so the export must match) or "report" (the
 * export matches, or a visible message says the project or some of its edits could not be
 * restored; landing on a fresh start or on Home without a word fails).
 *
 * Score: FAILING <n>, the failing main cases (lower is better); a case not run (--only) counts
 * as failing. HOLDOUT <passed>/<total> reports the holdout cases, which are not in the score.
 * Controls (the base build, upgraded to this one) must pass, every old build must be present,
 * each stored project must match its frozen snapshot (project-upgrade.frozen.json) and each
 * reference export its frozen fingerprint; otherwise the bench prints the worst score and
 * exits 2, because a scorer that can't see a working app must never pass. Needs ffmpeg.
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
  cpSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { resolveServedPath, servedFileInside } from "./serve-path.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const webRoot = path.resolve(here, "..");
const repoRoot = path.resolve(webRoot, "..", "..");
const fixtureDir = path.join(here, "fixtures", "upgrade");
const frozenFile = path.join(here, "project-upgrade.frozen.json");

const LOAD_MS = 30_000;
const DONE_MS = 90_000;
const SAVE_SETTLE_MS = 1_500;
const MESSAGE_WATCH_MS = 4_000;
const CASE_TIMEOUT_MS = 240_000;
const TOTAL_TIMEOUT_MS = 60 * 60_000;
const PINNED_BUILD = "chromium_headless_shell-1255";

// ---------------------------------------------------------------------------
// Frozen expectations

const FIXTURES = {
  "upgrade.png": "8808436e0e0a3ea2d3d6bcfdec2ebec56eb93f3e7d996ec6d72b8428e383bc71",
  "layer.png": "6911f6c83b9e9a95f9764b59aa762b062443a2b5e6fc9056e3bcf2fda3112a8b",
  "upgrade.mp4": "a3947f50865007e77474c274658bdb55be4f86865eedb30f25842577a9e7e594",
};

/** Production builds whose saved projects must reopen: merged releases and notable commits. */
const MAIN_BUILDS = [
  "0fa936ac", // initial public release
  "6149e121",
  "0f6969c4", // core invariant fixes
  "8f39aa98", // perf
  "9c30c778",
  "b92af633",
  "4cf8b683", // deleted code
  "c829dc17", // failure messages
  "62ded703", // keyboard
  "91b22302", // frame-exact video
];
const HOLDOUT_BUILDS = ["0cc4018d", "b1045c2c", "6388a873", "ad32a028", "53e76929", "1ea797c5"];
/** The build this branch starts from; upgrading it must work, or the bench can't see. */
const BASE_BUILD = "b22d1b21";

/**
 * What the user does in the old build. Each check proves the edits landed in the stored state
 * (so a reference without them can't pass as a reopened project without them).
 */
const FLOWS = {
  image: {
    file: "upgrade.png",
    check: (s) =>
      Array.isArray(s.annotations) &&
      s.annotations.some((a) => a.kind === "pen") &&
      s.annotations.some((a) => a.kind === "rectangle") &&
      s.annotations.some((a) => a.kind === "image") &&
      Array.isArray(s.redactions) &&
      s.redactions.length === 1 &&
      s.rotation === 270 &&
      s.flipX === true,
  },
  "video-trim": {
    file: "upgrade.mp4",
    check: (s) =>
      Array.isArray(s.segments) &&
      s.segments.filter((x) => x.deleted).length === 2 &&
      s.rotation === 90,
  },
  "video-split-mute": {
    file: "upgrade.mp4",
    check: (s) =>
      Array.isArray(s.segments) && s.segments.length === 2 && s.muted === true && s.flipX === true,
  },
};
const VIDEO_FLOWS_HOLDOUT = ["image", "video-trim"];

/**
 * Damage done to a project the base build saved, in the blank page, before this build loads.
 * Each is the body of a function (db, project, tx helpers) run in the page; see damageScript.
 */
const DAMAGE = {
  "unknown-annotation": {
    flow: "image",
    expect: "parity",
    run: "p.state.annotations = [...p.state.annotations, { id: 'future-1', kind: 'sticker', emoji: 'x', at: { x: 0.5, y: 0.5 }, color: '#fff', size: 4 }]; await putProject(p);",
  },
  "future-fields": {
    flow: "image",
    expect: "parity",
    run: "p.state = { ...p.state, tool: 'magic-wand', schemaVersion: 9, frame: { ...p.state.frame, grain: 0.4 }, annotationStyle: { ...p.state.annotationStyle, opacity: 0.5 } }; await putProject(p);",
  },
  "one-bad-annotation": {
    flow: "image",
    expect: "report",
    run: "const i = p.state.annotations.findIndex((a) => a.kind === 'rectangle'); p.state.annotations[i] = { ...p.state.annotations[i], rect: { x: 0.1, y: 0.1, width: 'wide', height: 0.2 } }; await putProject(p);",
  },
  "garbage-state": {
    flow: "image",
    expect: "report",
    run: 'p.state = \'{"tool":"pen","crop":{"x":0,\'; await putProject(p);',
  },
  "missing-file": {
    flow: "image",
    expect: "report",
    run: "await deleteBlob(p.id + ':file');",
  },
  "damaged-header": {
    flow: "video-trim",
    expect: "report",
    run: "p.meta = { name: p.meta.name }; await putProject(p);",
  },
  "segment-gap": {
    flow: "video-trim",
    expect: "report",
    run: "p.state.segments[1] = { ...p.state.segments[1], start: p.state.segments[1].start + 0.2 }; await putProject(p);",
  },
  "unknown-video-tool": {
    flow: "video-split-mute",
    expect: "parity",
    run: "p.state = { ...p.state, tool: 'color', grade: { lift: 0.1 } }; await putProject(p);",
  },
  "missing-layer": {
    flow: "image",
    expect: "report",
    run: "for (const id of p.extraFileIds) await deleteBlob(p.id + ':extra:' + id);",
  },
};
const DAMAGE_HOLDOUT = ["unknown-video-tool", "missing-layer"];

const upgradeCase = (build, flow) => ({ id: "upgrade/" + build + "/" + flow, build, flow });
const damageCase = (name) => ({
  id: "damaged/" + name,
  build: BASE_BUILD,
  flow: DAMAGE[name].flow,
  damage: name,
});

const CASES = [
  ...MAIN_BUILDS.flatMap((b) => Object.keys(FLOWS).map((f) => upgradeCase(b, f))),
  ...Object.keys(DAMAGE)
    .filter((d) => !DAMAGE_HOLDOUT.includes(d))
    .map(damageCase),
];
const HOLDOUT = [
  ...HOLDOUT_BUILDS.flatMap((b) => VIDEO_FLOWS_HOLDOUT.map((f) => upgradeCase(b, f))),
  ...DAMAGE_HOLDOUT.map(damageCase),
];
const CONTROLS = Object.keys(FLOWS).map((f) => ({ ...upgradeCase(BASE_BUILD, f), control: true }));
const EXPECTED_CASES = 37;
const EXPECTED_HOLDOUT = 14;

/** A message that says something could not be brought back. */
const REPORT =
  /couldn['’]?t|could not|can['’]?t|cannot|unable|damaged|corrupt|unreadable|missing|lost|not (be )?(fully )?(restored|opened|recovered|reopened)|left out|skipped|dropped/i;

// ---------------------------------------------------------------------------
// In-page helpers

/* eslint-disable */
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
  const loading = () =>
    [...document.querySelectorAll('[role=status], [aria-busy="true"]')]
      .filter(visible)
      .map(label)
      .filter((t) =>
        /…|\.\.\.|loading|decoding|reading|exporting|rendering|encoding|restoring/i.test(t),
      );
  const mainButton = () =>
    [...document.querySelectorAll("header button, button")].find(
      (b) =>
        visible(b) && /^(Export|Copy image|Save)\b/.test(label(b)) && label(b) !== "Export format",
    );
  const stage = () => {
    const all = [...document.querySelectorAll("canvas, video")].filter(visible);
    let best = null;
    let area = 0;
    for (const el of all) {
      const r = el.getBoundingClientRect();
      if (r.width * r.height > area) {
        area = r.width * r.height;
        best = el;
      }
    }
    return best;
  };
  window.__bench = {
    visible,
    label,
    home: () => [...document.querySelectorAll('button[aria-label="Choose file"]')].some(visible),
    ready: () => {
      const b = mainButton();
      return Boolean(b) && !b.disabled && loading().length === 0 && stage() !== null;
    },
    stageRect: () => {
      const el = stage();
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    },
    time: () => document.querySelector("video")?.currentTime ?? null,
    messages: () =>
      [
        ...document.querySelectorAll(
          "[role=alert], [role=alertdialog], [role=dialog], [role=status], [aria-live]",
        ),
      ]
        .filter(visible)
        .map((el) => (el.innerText || el.textContent || "").trim().replace(/\s+/g, " "))
        .filter((t) => t.length > 0),
  };
}

/** Reads every stored record of edit-here-db, blobs as their size and type. */
async function dumpDatabase() {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open("edit-here-db");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onupgradeneeded = () => {
      req.transaction.abort();
    };
  });
  const out = { version: db.version, stores: {} };
  for (const name of db.objectStoreNames) {
    const tx = db.transaction(name, "readonly");
    const store = tx.objectStore(name);
    const get = (r) =>
      new Promise(
        (res, rej) => ((r.onsuccess = () => res(r.result)), (r.onerror = () => rej(r.error))),
      );
    const keys = await get(store.getAllKeys());
    const values = await get(store.getAll());
    out.stores[name] = keys.map((k, i) => {
      const v = values[i];
      const plain = (x) =>
        x instanceof Blob
          ? { blob: true, size: x.size, type: x.type }
          : x && typeof x === "object" && !Array.isArray(x)
            ? Object.fromEntries(Object.entries(x).map(([kk, vv]) => [kk, plain(vv)]))
            : x;
      return [String(k), plain(v)];
    });
  }
  db.close();
  return out;
}

/** Wraps a damage body: p is the only stored project header. */
function damageScript(body) {
  return (
    "(async () => {" +
    "const db = await new Promise((res, rej) => { const r = indexedDB.open('edit-here-db'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });" +
    "const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });" +
    "const done = (tx) => new Promise((res, rej) => { tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });" +
    "const headers = await req(db.transaction('projects').objectStore('projects').getAll());" +
    "if (headers.length !== 1) throw new Error('want one stored project, found ' + headers.length);" +
    "const p = structuredClone(headers[0]);" +
    "const putProject = async (h) => { const tx = db.transaction('projects', 'readwrite'); tx.objectStore('projects').put(h, h.id); await done(tx); };" +
    "const deleteBlob = async (key) => { const tx = db.transaction('blobs', 'readwrite'); tx.objectStore('blobs').delete(key); await done(tx); };" +
    body +
    "db.close(); return true; })()"
  );
}
/* eslint-enable */
const PAGE_HELPERS = "(" + pageHelpers.toString() + ")();";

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

const BLANK = "<!doctype html><meta charset=utf-8><title>blank</title>";

/** A static server whose bundle can be switched; /__blank is an empty page on the origin. */
function switchableServer() {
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
  const state = { dist: null };
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/__blank")
      return res
        .writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
        .end(BLANK);
    // The service worker would keep serving the old build after the switch.
    if (url.pathname === "/sw.js" || state.dist === null) return res.writeHead(404).end();
    const dist = state.dist;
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
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, state })));
}

const KEYS = {
  p: { key: "p", code: "KeyP", windowsVirtualKeyCode: 80, text: "p" },
  u: { key: "u", code: "KeyU", windowsVirtualKeyCode: 85, text: "u" },
  r: { key: "r", code: "KeyR", windowsVirtualKeyCode: 82, text: "r" },
  R: { key: "R", code: "KeyR", windowsVirtualKeyCode: 82, text: "R", modifiers: 8 },
  f: { key: "f", code: "KeyF", windowsVirtualKeyCode: 70, text: "f" },
  i: { key: "i", code: "KeyI", windowsVirtualKeyCode: 73, text: "i" },
  o: { key: "o", code: "KeyO", windowsVirtualKeyCode: 79, text: "o" },
  s: { key: "s", code: "KeyS", windowsVirtualKeyCode: 83, text: "s" },
  m: { key: "m", code: "KeyM", windowsVirtualKeyCode: 77, text: "m" },
  v: { key: "v", code: "KeyV", windowsVirtualKeyCode: 86, text: "v" },
  e: { key: "e", code: "KeyE", windowsVirtualKeyCode: 69, modifiers: 2 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
};

// ---------------------------------------------------------------------------
// Comparing exports

function probe(file) {
  const out = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-count_frames",
      "-show_entries",
      "stream=codec_type,width,height,nb_read_frames",
      "-of",
      "json",
      file,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
  );
  const streams = JSON.parse(out).streams ?? [];
  const video = streams.find((s) => s.codec_type === "video");
  return {
    width: video?.width ?? 0,
    height: video?.height ?? 0,
    frames: Number(video?.nb_read_frames ?? 0),
    audio: streams.some((s) => s.codec_type === "audio"),
  };
}

function rawFrames(file, filter, pixFmt) {
  return execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      file,
      "-map",
      "0:v:0",
      ...(filter ? ["-vf", filter] : []),
      "-f",
      "rawvideo",
      "-pix_fmt",
      pixFmt,
      "-",
    ],
    { maxBuffer: 512 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
  );
}

/** Decoded pixels of an export, hashed: muxers stamp the time, pixels don't change. */
function fingerprint(file, kind) {
  const bytes =
    kind === "image"
      ? rawFrames(file, null, "rgba")
      : rawFrames(file, "scale=64:36:flags=area", "gray");
  const p = probe(file);
  return (
    p.width +
    "x" +
    p.height +
    " f" +
    p.frames +
    (p.audio ? " a " : " - ") +
    createHash("sha256").update(bytes).digest("hex").slice(0, 16)
  );
}

/** Why export b doesn't match reference a, or null when it does. */
function compareExports(a, b, kind) {
  const pa = probe(a);
  const pb = probe(b);
  if (pa.width !== pb.width || pa.height !== pb.height)
    return "size " + pb.width + "x" + pb.height + ", reference " + pa.width + "x" + pa.height;
  if (kind === "image") {
    const ra = rawFrames(a, null, "rgba");
    const rb = rawFrames(b, null, "rgba");
    if (ra.length !== rb.length) return "decoded size differs";
    let sum = 0;
    let off = 0;
    for (let i = 0; i < ra.length; i += 4) {
      let worst = 0;
      for (let c = 0; c < 4; c++) {
        const d = Math.abs(ra[i + c] - rb[i + c]);
        sum += d;
        if (d > worst) worst = d;
      }
      if (worst > 32) off++;
    }
    const mean = sum / ra.length;
    const share = off / (ra.length / 4);
    if (mean > 1.5 || share > 0.005)
      return "pixels differ: mean " + mean.toFixed(2) + ", " + (share * 100).toFixed(2) + "% off";
    return null;
  }
  if (pa.audio !== pb.audio)
    return (
      "audio " +
      (pb.audio ? "present" : "missing") +
      ", reference " +
      (pa.audio ? "has it" : "has none")
    );
  if (Math.abs(pa.frames - pb.frames) > 1) return pb.frames + " frames, reference " + pa.frames;
  const fa = rawFrames(a, "scale=64:36:flags=area", "gray");
  const fb = rawFrames(b, "scale=64:36:flags=area", "gray");
  const size = 64 * 36;
  const n = Math.min(fa.length, fb.length) / size;
  let worstFrame = 0;
  for (let f = 0; f < n; f++) {
    let sum = 0;
    for (let i = f * size; i < (f + 1) * size; i++) sum += Math.abs(fa[i] - fb[i]);
    worstFrame = Math.max(worstFrame, sum / size);
  }
  if (worstFrame > 4) return "frames differ: worst mean " + worstFrame.toFixed(2);
  return null;
}

/** The parts of a stored state a flow checks, for setup errors. */
const summarize = (s) => ({
  kinds: s?.annotations?.map((a) => a.kind),
  redactions: s?.redactions?.length,
  segments: s?.segments?.map((x) => [x.start, x.end, x.deleted]),
  rotation: s?.rotation,
  flipX: s?.flipX,
  muted: s?.muted,
});

/** The stored editor state with ids and float noise normalized, for the frozen snapshot. */
function snapshotOf(dump) {
  const projects = dump.stores.projects ?? [];
  if (projects.length !== 1) return "projects:" + projects.length;
  const header = projects[0][1];
  const ids = new Map();
  const norm = (x, key) => {
    if (typeof x === "number") return Math.round(x * 1e4) / 1e4;
    if (
      typeof x === "string" &&
      (key === "id" ||
        key === "assetId" ||
        key === "selectedAnnotationId" ||
        key === "selectedRedactionId")
    ) {
      if (!ids.has(x)) ids.set(x, "#" + ids.size);
      return ids.get(x);
    }
    if (Array.isArray(x)) return x.map((v) => norm(v, key === "extraFileIds" ? "id" : null));
    if (x && typeof x === "object")
      return Object.fromEntries(
        Object.keys(x)
          .toSorted()
          .map((k) => [k, norm(x[k], k)]),
      );
    return x;
  };
  const body = JSON.stringify({
    meta: norm(header.meta),
    state: norm(header.state),
    extras: norm(header.extraFileIds, "extraFileIds"),
  });
  return createHash("sha256").update(body).digest("hex").slice(0, 16);
}

// ---------------------------------------------------------------------------
// Old builds

function oldBuildDir() {
  return path.resolve(
    arg("--old-builds") ??
      process.env.EDIT_HERE_OLD_BUILDS ??
      path.join(process.env.TMPDIR || tmpdir(), "edit-here-old-builds"),
  );
}

function buildOld(dir, shas) {
  mkdirSync(dir, { recursive: true });
  for (const sha of shas) {
    const out = path.join(dir, sha);
    if (existsSync(path.join(out, "index.html"))) continue;
    const wt = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), "upgrade-wt-"));
    say("building " + sha + " ...");
    try {
      execFileSync("git", ["-C", repoRoot, "worktree", "add", "--detach", wt, sha], {
        stdio: "ignore",
      });
      execFileSync("pnpm", ["install", "--frozen-lockfile", "--filter", "@edit-here/web..."], {
        cwd: wt,
        stdio: "ignore",
        env: { ...process.env, CI: "1" },
      });
      execFileSync("npx", ["vite", "build", "--logLevel", "error"], {
        cwd: path.join(wt, "apps", "web"),
        stdio: "ignore",
      });
      mkdirSync(out, { recursive: true });
      cpSync(path.join(wt, "apps", "web", "dist"), out, { recursive: true });
    } finally {
      execFileSync("git", ["-C", repoRoot, "worktree", "remove", "--force", wt], {
        stdio: "ignore",
      });
      rmSync(wt, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// One case

async function runOne(env, c) {
  const { browser, scratch, oldDir, newDist } = env;
  const flow = FLOWS[c.flow];
  const kind = c.flow === "image" ? "image" : "video";
  const runId = c.id.replace(/[^a-z0-9]+/gi, "-");
  const downloadDir = path.join(scratch, "downloads", runId);
  mkdirSync(downloadDir, { recursive: true });
  const cleanup = [];
  const downloads = [];
  const { server, state: serving } = await switchableServer();
  cleanup.push(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  const { browserContextId } = await browser.send("Target.createBrowserContext", {
    disposeOnDetach: true,
  });
  cleanup.push(() =>
    browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {}),
  );
  await browser.send("Browser.setDownloadBehavior", {
    behavior: "allowAndName",
    browserContextId,
    downloadPath: downloadDir,
    eventsEnabled: true,
  });
  const { targetId } = await browser.send("Target.createTarget", {
    url: "about:blank",
    browserContextId,
  });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  const chooser = { count: 0, last: null };
  const off = browser.on((method, params, sid) => {
    if (method === "Browser.downloadWillBegin" && params.frameId === targetId)
      downloads.push({ guid: params.guid, name: params.suggestedFilename, done: false });
    else if (method === "Browser.downloadProgress" && params.state === "completed") {
      const d = downloads.find((x) => x.guid === params.guid);
      if (d) d.done = true;
    } else if (method === "Page.fileChooserOpened" && sid === sessionId) {
      chooser.count++;
      chooser.last = params;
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
    await sleep(120);
  };
  const mouse = (type, x, y) =>
    send("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: "left",
      buttons: type === "mouseReleased" ? 0 : 1,
      clickCount: 1,
      pointerType: "mouse",
    });
  /** Drags across the stage between two points given as fractions of it. */
  const drag = async (from, to) => {
    const r = await bench("stageRect()");
    if (r === null) throw new Error("setup: no stage to draw on");
    const at = (f) => [r.x + r.width * f[0], r.y + r.height * f[1]];
    const [x0, y0] = at(from);
    const [x1, y1] = at(to);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0, y: y0 });
    await mouse("mousePressed", x0, y0);
    for (let i = 1; i <= 10; i++) {
      await send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: x0 + ((x1 - x0) * i) / 10,
        y: y0 + ((y1 - y0) * i) / 10 + (i % 2) * 2,
        button: "left",
        buttons: 1,
      });
      await sleep(16);
    }
    await mouse("mouseReleased", x1, y1);
    await sleep(250);
  };
  const stepTo = async (target) => {
    for (let i = 0; i < 200; i++) {
      const t = await bench("time()");
      if (t !== null && t >= target - 1 / 60) break;
      await press("ArrowRight");
    }
    await sleep(300);
    const t = await bench("time()");
    if (t === null || Math.abs(t - target) > 1 / 50)
      throw new Error("setup: playhead at " + t + " s, not " + target + " s");
  };
  const completed = () =>
    downloads.filter((d) => d.done && existsSync(path.join(downloadDir, d.guid)));
  const exportOnce = async (what) => {
    const before = downloads.length;
    await press("e");
    const done = await waitFor(
      () => completed().length > before && downloads.length > before,
      DONE_MS,
    );
    if (!done) return null;
    await sleep(300);
    const d = downloads[downloads.length - 1];
    if (!d.done) return null;
    const file = path.join(downloadDir, what + path.extname(d.name));
    cpSync(path.join(downloadDir, d.guid), file);
    return file;
  };
  const goBlank = async () => {
    await send("Page.navigate", { url: origin + "/__blank" });
    if (
      !(await waitFor(
        () =>
          evaluate("document.title === 'blank' && document.readyState === 'complete'").catch(
            () => false,
          ),
        10_000,
      ))
    )
      throw new Error("blank page never loaded");
  };

  try {
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Network.enable");
    await send("Network.setBypassServiceWorker", { bypass: true });
    await send("Network.setCacheDisabled", { cacheDisabled: true });
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await send("Page.setInterceptFileChooserDialog", { enabled: true });

    // 1. The old build makes and exports the project.
    serving.dist = path.join(oldDir, c.build);
    await send("Page.navigate", { url: origin + "/" });
    if (!(await waitFor(() => bench("home()").catch(() => false), LOAD_MS)))
      throw new Error("setup: old build's Home never loaded");
    const n = chooser.count;
    await evaluate("document.querySelector('button[aria-label=\"Choose file\"]').click()");
    if (!(await waitFor(() => chooser.count > n, 5_000)))
      throw new Error("setup: no file chooser opened");
    await send("DOM.setFileInputFiles", {
      files: [path.join(fixtureDir, flow.file)],
      backendNodeId: chooser.last.backendNodeId,
    });
    if (!(await waitFor(() => bench("ready()").catch(() => false), LOAD_MS)))
      throw new Error("setup: old build's editor never became ready");
    await sleep(600);
    if (c.flow === "image") {
      await press("p");
      await drag([0.12, 0.2], [0.42, 0.5]);
      await press("u");
      await drag([0.55, 0.15], [0.85, 0.45]);
      await press("r");
      await drag([0.15, 0.62], [0.55, 0.85]);
      await press("v");
      const { result } = await send("Runtime.evaluate", {
        expression: "document.querySelector('input[type=file][accept=\"image/*\"]')",
      });
      if (!result.objectId) throw new Error("setup: no layer picker input");
      await send("DOM.setFileInputFiles", {
        files: [path.join(fixtureDir, "layer.png")],
        objectId: result.objectId,
      });
      await sleep(1200);
      await press("Escape");
      await press("R");
      await press("f");
    } else if (c.flow === "video-trim") {
      await stepTo(0.5);
      await press("i");
      await stepTo(1.5);
      await press("o");
      await press("r");
    } else {
      await stepTo(1);
      await press("s");
      await press("m");
      await press("f");
    }
    await sleep(SAVE_SETTLE_MS);
    if (!(await waitFor(() => bench("ready()"), 20_000)))
      throw new Error("setup: old editor not ready after the edits");
    const reference = await exportOnce("reference");
    if (reference === null) throw new Error("setup: the old build's export wrote nothing");
    await sleep(SAVE_SETTLE_MS);
    await goBlank();
    const stored = await evaluate("(" + dumpDatabase.toString() + ")()");
    const projects = stored.stores.projects ?? [];
    if (projects.length !== 1)
      throw new Error("setup: old build stored " + projects.length + " projects");
    const header = projects[0][1];
    if (!flow.check(header.state))
      throw new Error(
        "setup: the edits are not in the stored state: " + JSON.stringify(summarize(header.state)),
      );
    const snapshot = snapshotOf(stored);
    const refPrint = fingerprint(reference, kind);

    if (c.damage !== undefined) await evaluate(damageScript(DAMAGE[c.damage].run));

    // 2. This build reloads the tab.
    serving.dist = newDist;
    const seen = new Set();
    const watch = async () => {
      for (const m of (await bench("messages()").catch(() => [])) ?? []) seen.add(m);
    };
    await send("Page.navigate", { url: origin + "/" });
    const landed = await waitFor(async () => {
      await watch();
      if (await bench("ready()").catch(() => false)) return "editor";
      // Home showing without a restore in progress.
      if (
        (await bench("home()").catch(() => false)) &&
        !(await evaluate("document.body.innerText.includes('Restoring')").catch(() => true))
      )
        return "home";
      return false;
    }, LOAD_MS);
    const end = Date.now() + MESSAGE_WATCH_MS;
    while (Date.now() < end) {
      await watch();
      await sleep(200);
    }
    let reopened = null;
    let mismatch = null;
    if ((await bench("ready()").catch(() => false)) === true) {
      reopened = await exportOnce("reopened");
      for (let i = 0; i < 10; i++) {
        await watch();
        await sleep(200);
      }
      if (reopened !== null) mismatch = compareExports(reference, reopened, kind);
    }
    const reports = [...seen].filter((m) => REPORT.test(m));
    const result = {
      snapshot,
      refPrint,
      landed: landed ?? "nothing",
      messages: [...seen].slice(0, 8),
    };
    const expect = c.damage === undefined ? "parity" : DAMAGE[c.damage].expect;
    const parity = reopened !== null && mismatch === null;
    if (parity && (expect === "report" || reports.length === 0))
      return { ...result, pass: true, why: "reopened, export matches" };
    if (expect === "report" && reports.length > 0)
      return { ...result, pass: true, why: "reported: " + reports[0].slice(0, 120) };
    const why =
      landed === null
        ? "this build showed neither the editor nor Home"
        : reopened === null
          ? landed === "home"
            ? "landed on Home" + (reports.length ? "" : " without a word")
            : "reopened but the export wrote nothing"
          : mismatch !== null
            ? "export differs (" + mismatch + ")" + (reports.length ? "" : ", no message")
            : "export matches but a failure message showed: " + reports[0];
    return { ...result, pass: false, why };
  } finally {
    for (const fn of cleanup.toReversed()) await fn();
  }
}

// ---------------------------------------------------------------------------
// Main

const say = (line) => process.stdout.write(line + "\n");

async function scoreAll() {
  const only = arg("--only") === null ? null : new RegExp(arg("--only"));
  const jsonOut = arg("--json");
  const withHoldout = !process.argv.includes("--no-holdout");
  const writeFrozen = process.argv.includes("--write-frozen");
  const jobs = Number(arg("--jobs") ?? 3);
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
  }
  for (const [name, sha] of Object.entries(FIXTURES)) {
    const file = path.join(fixtureDir, name);
    const got = existsSync(file)
      ? createHash("sha256").update(readFileSync(file)).digest("hex")
      : "missing";
    if (got !== sha) blindReasons.push("fixture " + name + " changed (" + got.slice(0, 12) + ")");
  }
  const oldDir = oldBuildDir();
  const allBuilds = [...new Set([...MAIN_BUILDS, ...HOLDOUT_BUILDS, BASE_BUILD])];
  if (process.argv.includes("--build-old")) buildOld(oldDir, allBuilds);
  for (const sha of allBuilds)
    if (!existsSync(path.join(oldDir, sha, "index.html")))
      blindReasons.push("old build " + sha + " missing in " + oldDir + " (run with --build-old)");
  const frozen = existsSync(frozenFile) ? JSON.parse(readFileSync(frozenFile, "utf8")) : null;
  if (frozen === null && !writeFrozen)
    blindReasons.push("no frozen file " + path.basename(frozenFile));

  const scratch = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), "project-upgrade-"));
  const cleanup = [() => rmSync(scratch, { recursive: true, force: true })];
  process.on("exit", () => cleanup.toReversed().forEach((fn) => fn()));

  let newDist = arg("--dist");
  if (newDist === null) {
    newDist = path.join(scratch, "dist");
    const { build } = await import("vite");
    await build({
      root: webRoot,
      configFile: path.join(webRoot, "vite.config.ts"),
      logLevel: "error",
      build: { outDir: newDist, emptyOutDir: true },
    });
  }
  newDist = path.resolve(newDist);

  const chrome = spawn(
    chromePath,
    [
      "--headless",
      "--no-sandbox",
      "--no-first-run",
      "--remote-debugging-port=0",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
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
  if (frozen !== null && !writeFrozen && frozen.browser !== browserVersion)
    blindReasons.push("browser " + browserVersion + ", frozen with " + frozen.browser);
  const env = { browser, scratch, oldDir, newDist };

  const pool = async (list) => {
    const rows = Array.from({ length: list.length });
    let next = 0;
    const worker = async () => {
      for (;;) {
        const i = next++;
        if (i >= list.length) return;
        const c = list[i];
        const started = Date.now();
        try {
          rows[i] = { id: c.id, ...(await withTimeout(runOne(env, c), CASE_TIMEOUT_MS, c.id)) };
        } catch (error) {
          rows[i] = {
            id: c.id,
            pass: false,
            setup: error.message.startsWith("setup:"),
            why: error.message,
          };
        }
        rows[i].ms = Date.now() - started;
        say(
          (rows[i].pass ? "PASS " : "FAIL ") +
            c.id +
            "  " +
            rows[i].why +
            "  (" +
            Math.round(rows[i].ms / 1000) +
            " s)",
        );
      }
    };
    await Promise.all(Array.from({ length: Math.min(jobs, list.length) }, worker));
    return rows;
  };

  const run = async () => {
    if (blindReasons.length > 0) return null;
    const wanted = (c) => only === null || only.test(c.id);
    const controls = await pool(CONTROLS.filter(wanted));
    const main = await pool(CASES.filter(wanted));
    const holdout = withHoldout ? await pool(HOLDOUT.filter(wanted)) : [];
    return { controls, main, holdout };
  };
  const result = await withTimeout(run(), TOTAL_TIMEOUT_MS, "bench");

  const allRows = result === null ? [] : [...result.controls, ...result.main, ...result.holdout];
  for (const row of allRows) if (row.setup) blindReasons.push(row.id + ": " + row.why);
  for (const row of result?.controls ?? [])
    if (!row.pass) blindReasons.push("control " + row.id + " fails: " + row.why);
  if (writeFrozen && result !== null && blindReasons.length === 0) {
    const snapshots = {};
    const references = {};
    for (const row of allRows) {
      if (row.snapshot === undefined) continue;
      snapshots[row.id] = row.snapshot;
      references[row.id] = row.refPrint;
    }
    writeFileSync(
      frozenFile,
      JSON.stringify(
        {
          browser: browserVersion,
          cases: CASES.map((c) => c.id),
          holdout: HOLDOUT.map((c) => c.id),
          snapshots,
          references,
        },
        null,
        2,
      ) + "\n",
    );
    say("wrote " + path.relative(process.cwd(), frozenFile));
  } else if (frozen !== null && result !== null) {
    if (
      JSON.stringify(frozen.cases) !== JSON.stringify(CASES.map((c) => c.id)) ||
      JSON.stringify(frozen.holdout) !== JSON.stringify(HOLDOUT.map((c) => c.id))
    )
      blindReasons.push("case list differs from the frozen one");
    for (const row of allRows) {
      if (row.snapshot === undefined) continue;
      if (frozen.snapshots[row.id] !== row.snapshot)
        blindReasons.push(
          row.id + ": stored project " + row.snapshot + ", frozen " + frozen.snapshots[row.id],
        );
      if (frozen.references[row.id] !== row.refPrint)
        blindReasons.push(
          row.id + ": old export " + row.refPrint + ", frozen " + frozen.references[row.id],
        );
    }
  }

  const blind = blindReasons.length > 0;
  const passedMain = new Set((result?.main ?? []).filter((r) => r.pass).map((r) => r.id));
  const failing = blind ? CASES.length : CASES.filter((c) => !passedMain.has(c.id)).length;
  const holdoutPassed = blind ? 0 : (result?.holdout ?? []).filter((r) => r.pass).length;
  if (jsonOut)
    writeFileSync(
      jsonOut,
      JSON.stringify({ failing, holdoutPassed, blindReasons, rows: allRows }, null, 2),
    );
  for (const reason of blindReasons) say("BLIND " + reason);
  say("FAILING " + failing);
  say("HOLDOUT " + holdoutPassed + "/" + HOLDOUT.length);
  process.exit(blind ? 2 : 0);
}

scoreAll().catch((error) => {
  console.warn(error);
  say("FAILING " + CASES.length);
  say("HOLDOUT 0/" + HOLDOUT.length);
  process.exit(2);
});
