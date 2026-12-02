#!/usr/bin/env node
/**
 * Keyboard-only bench: every task a mouse user can do, done with the keyboard alone.
 *
 *   node apps/web/bench/keyboard-tasks.mjs [--only <regex>] [--json out.json] [--dist <dir>]
 *                                          [--shots <dir>]
 *
 * Builds the production bundle (or serves --dist) and drives headless Chromium over the DevTools
 * protocol. A task may only send key events: the session refuses every mouse, touch and drag
 * input, and the scorer never calls focus(), click() or any app code. Controls are found the way
 * a keyboard user finds them: by pressing Tab (or arrows inside a group or menu) until the
 * focused element's accessible name matches.
 *
 * A task passes when all of these hold:
 *   - its steps finish and the saved document (IndexedDB) or the download, clipboard write or
 *     DOM state matches the frozen expectation below;
 *   - every focus stop it visits shows a visible focus indicator: between the screenshot before
 *     and after focus arrives, at least the element's perimeter in pixels (a 1 px ring) inside
 *     its box grown by 4 px changes with a contrast ratio of 3:1 or more (WCAG 1.4.11), measured
 *     120 ms after the key and again 500 ms later if the first look finds no ring;
 *   - no focus trap: from where the task ends, Tab walks the page and gets back to the first tab
 *     stop (or out of the document) within 150 presses. The modal shortcut sheet is the one
 *     intended trap; its task checks that Tab stays inside and Escape leaves.
 *
 * Shapes and text have no keyboard path on main, so their tasks fix one: Tab to a focusable
 * drawing surface inside the image stage whose accessible name or description mentions Enter,
 * press Enter to add the active tool's item, and use the arrows to move it. A task that needs a
 * key other than Tab, Shift+Tab, Enter, Space, Escape, the arrows or typing into a text field
 * uses a shortcut that KEYBIND_CATALOG already lists (Mod+Z, Mod+Shift+Z, ?).
 *
 * Score: SCORE <n> = failed tasks + distinct focus stops with no visible indicator (lower is
 * better, target 0). A task not run (--only) counts as failed. The task list is frozen; a run
 * whose list differs exits 2 with the worst score.
 *
 * Chromium: CHROME_PATH, else Playwright's cached chrome-headless-shell or chromium.
 */
import { spawn } from "node:child_process";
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
import { inflateSync } from "node:zlib";
import { resolveServedPath, servedFileInside } from "./serve-path.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const webRoot = path.resolve(here, "..");
const fixtures = path.join(here, "fixtures");

const TASK_TIMEOUT_MS = 120_000;
const TOTAL_TIMEOUT_MS = 30 * 60_000;
const CONCURRENCY = 6;
const SETTLE_MS = 120;
const RING_LATE_MS = 500;
const RING_GROW = 4;
const RING_CONTRAST = 3;
const WALK_MAX = 150;
const TAB_MAX = 90;
const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const FRAME = 1 / 30;
const otherFormat = (x) =>
  x?.role === "menuitemradio" && x.checked === "false" && /^(MP4|WebM)$/.test(x.name);

// ---------------------------------------------------------------------------
// In-page reads (no writes, no focus changes)

const PAGE_HELPERS = String.raw`
(() => {
  if (window.__kb) return;
  let nextId = 1;
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05;
  };
  const text = (el) => (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ");
  const byIds = (ids) =>
    ids.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean).map(text).join(" ").trim();
  const name = (el) => {
    const label = el.getAttribute("aria-label");
    if (label && label.trim()) return label.trim();
    const by = el.getAttribute("aria-labelledby");
    if (by) { const t = byIds(by); if (t) return t; }
    if (el.labels && el.labels.length) { const t = [...el.labels].map(text).join(" ").trim(); if (t) return t; }
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA")
      return (el.getAttribute("placeholder") || el.getAttribute("title") || "").trim();
    return text(el) || (el.getAttribute("title") || "").trim();
  };
  const description = (el) =>
    [el.getAttribute("aria-description") || "", el.getAttribute("aria-describedby") ? byIds(el.getAttribute("aria-describedby")) : "", el.getAttribute("title") || ""].join(" ").trim();
  const role = (el) => {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      return { range: "slider", checkbox: "checkbox", radio: "radio", button: "button", submit: "button" }[type] || "textbox";
    }
    if (tag === "textarea") return "textbox";
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "select") return "combobox";
    return tag;
  };
  const key = (el) => { if (!el.__kbid) el.__kbid = nextId++; return el.__kbid; };
  const box = (el) => {
    let cur = el;
    for (let i = 0; cur && cur !== document.body && i < 4; i++) {
      const r = cur.getBoundingClientRect();
      if (r.width >= 4 && r.height >= 4 && visible(cur)) return { x: r.x, y: r.y, w: r.width, h: r.height };
      cur = cur.parentElement;
    }
    return null;
  };
  const groupOf = (el) => {
    const g = el.parentElement && el.parentElement.closest('[role=group],[role=radiogroup],[role=toolbar],[role=menu],[role=tablist]');
    return g ? name(g) : "";
  };
  const describe = (el) => ({
    id: key(el),
    name: name(el),
    desc: description(el),
    role: role(el),
    tag: el.tagName.toLowerCase(),
    rect: box(el),
    group: groupOf(el),
    inStage: Boolean(el.closest('section[aria-label="Image"]')),
    inDialog: Boolean(el.closest('[role=dialog],[role=alertdialog]')),
    inMenu: Boolean(el.closest('[role=menu]')),
    pressed: el.getAttribute("aria-pressed"),
    checked: el.getAttribute("aria-checked"),
    valuenow: el.getAttribute("aria-valuenow"),
    disabled: Boolean(el.disabled),
  });
  const focusable = 'a[href],button,input,select,textarea,[tabindex],[contenteditable="true"],summary,audio[controls],video[controls]';
  const tabbable = (el) =>
    el.tabIndex >= 0 && !el.disabled && !el.closest("[inert]") && box(el) !== null &&
    !(el.tagName === "INPUT" && el.type === "hidden");
  const openDb = () => new Promise((res, rej) => { const r = indexedDB.open("edit-here-db"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const get = (db, store, k) => new Promise((res, rej) => { const r = db.transaction(store).objectStore(store).get(k); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const pressedTool = () => {
    const bar = [...document.querySelectorAll('[aria-label="Image tools"],[aria-label="Video tools"]')].find(visible);
    if (!bar) return null;
    const on = [...bar.querySelectorAll('[aria-pressed="true"]')].find(visible);
    return on ? name(on) : "";
  };
  window.__kb = {
    active: () => {
      const el = document.activeElement;
      if (!el || el === document.body || el === document.documentElement) return null;
      return describe(el);
    },
    first: () => { const el = [...document.querySelectorAll(focusable)].find(tabbable); return el ? describe(el) : null; },
    page: () => {
      const root = document.querySelector(".app-root");
      const app = root ? root.getAttribute("data-state") : null;
      const image = [...document.querySelectorAll('[aria-label="Image tools"]')].some(visible);
      const video = [...document.querySelectorAll('[aria-label="Video tools"]')].some(visible);
      return {
        app,
        kind: app === "idle" ? "home" : image ? "image" : video ? "video" : String(app),
        tool: pressedTool(),
        dialog: [...document.querySelectorAll('[role=dialog],[role=alertdialog]')].filter(visible).map(name),
        menu: [...document.querySelectorAll("[role=menu]")].some(visible),
        clipWrites: window.__clipWrites || 0,
      };
    },
    find: (selector, pattern) => {
      const el = [...document.querySelectorAll(selector)].find((e) => visible(e) && new RegExp(pattern).test(name(e)));
      return el ? describe(el) : null;
    },
    ready: () => {
      const b = [...document.querySelectorAll('button[aria-label^="Export "], button[aria-label="Save"]')].find((x) => x.getAttribute("aria-label") !== "Export format" && visible(x));
      return Boolean(b && !b.disabled);
    },
    text: (selector) => { const el = [...document.querySelectorAll(selector)].find(visible); return el ? text(el) : null; },
    record: async () => {
      const id = sessionStorage.getItem("edit-here:active-project");
      if (!id) return null;
      const db = await openDb();
      try { const r = await get(db, "projects", id); return r ? JSON.parse(JSON.stringify({ id: r.id, meta: r.meta, state: r.state })) : null; }
      finally { db.close(); }
    },
    naturalSize: async () => {
      const id = sessionStorage.getItem("edit-here:active-project");
      const db = await openDb();
      try {
        const blob = await get(db, "blobs", id + ":file");
        const bitmap = await createImageBitmap(blob);
        const size = { w: bitmap.width, h: bitmap.height };
        bitmap.close();
        return size;
      } finally { db.close(); }
    },
  };
})();
`;

/** Counts successful clipboard writes; installed before the app loads. */
const CLIPBOARD_PROBE = String.raw`
(() => {
  const c = navigator.clipboard;
  if (!c) return;
  for (const method of ["write", "writeText"]) {
    const original = c[method];
    if (typeof original !== "function") continue;
    c[method] = function (...args) {
      return original.apply(this, args).then((v) => { window.__clipWrites = (window.__clipWrites || 0) + 1; return v; });
    };
  }
})();
`;

// ---------------------------------------------------------------------------
// Keys

const MODIFIERS = { Alt: 1, Ctrl: 2, Meta: 4, Shift: 8 };
const NAMED = {
  Tab: { code: "Tab", keyCode: 9 },
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  "?": { key: "?", code: "Slash", keyCode: 191, text: "?", shift: true },
};

function keyEvent(combo) {
  const parts = combo === "?" ? ["?"] : combo.split("+");
  const last = parts.pop();
  let modifiers = 0;
  for (const m of parts) {
    if (!(m in MODIFIERS)) throw new Error("unknown modifier " + m);
    modifiers |= MODIFIERS[m];
  }
  const named = NAMED[last];
  if (named) {
    if (named.shift) modifiers |= MODIFIERS.Shift;
    const text =
      modifiers & (MODIFIERS.Ctrl | MODIFIERS.Meta | MODIFIERS.Alt) ? undefined : named.text;
    return {
      key: named.key ?? last,
      code: named.code,
      windowsVirtualKeyCode: named.keyCode,
      modifiers,
      text,
    };
  }
  if (last.length !== 1) throw new Error("unknown key " + last);
  const upper = last.toUpperCase();
  const shifted = (modifiers & MODIFIERS.Shift) !== 0;
  const letter = /[A-Z]/.test(upper);
  const key = letter ? (shifted ? upper : last.toLowerCase()) : last;
  const code = letter ? "Key" + upper : /[0-9]/.test(last) ? "Digit" + last : undefined;
  const plain = (modifiers & (MODIFIERS.Ctrl | MODIFIERS.Meta | MODIFIERS.Alt)) === 0;
  return {
    key,
    code,
    windowsVirtualKeyCode: upper.charCodeAt(0),
    modifiers,
    text: plain ? key : undefined,
  };
}

// ---------------------------------------------------------------------------
// Screenshots and the focus-ring measure

function decodePng(buf) {
  let pos = 8;
  let width = 0;
  let height = 0;
  let bpp = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error("unsupported PNG layout");
      bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[data[9]];
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const row = y * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[src + x];
      const a = x >= bpp ? out[row + x - bpp] : 0;
      const b = y > 0 ? out[row - stride + x] : 0;
      const c = x >= bpp && y > 0 ? out[row - stride + x - bpp] : 0;
      let p = v;
      if (filter === 1) p = v + a;
      else if (filter === 2) p = v + b;
      else if (filter === 3) p = v + ((a + b) >> 1);
      else if (filter === 4) {
        const e = a + b - c;
        const pa = Math.abs(e - a);
        const pb = Math.abs(e - b);
        const pc = Math.abs(e - c);
        p = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      out[row + x] = p & 255;
    }
  }
  return { width, height, bpp, data: out };
}

const LINEAR = Array.from({ length: 256 }, (_, i) => {
  const s = i / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
});

function luminance(img, i) {
  const d = img.data;
  if (img.bpp < 3) return LINEAR[d[i]];
  return 0.2126 * LINEAR[d[i]] + 0.7152 * LINEAR[d[i + 1]] + 0.0722 * LINEAR[d[i + 2]];
}

const grow = (r, n) => ({ x: r.x - n, y: r.y - n, w: r.w + 2 * n, h: r.h + 2 * n });
const inside = (r, x, y) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
const overlaps = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** Pixels around the focused box whose contrast changed by 3:1 or more, against its perimeter. */
function ringVisible(before, after, rect, previous) {
  if (rect === null || before.width !== after.width || before.height !== after.height)
    return { visible: false, changed: 0, need: 0 };
  const area = grow(rect, RING_GROW);
  const x0 = Math.max(0, Math.floor(area.x));
  const y0 = Math.max(0, Math.floor(area.y));
  const x1 = Math.min(after.width, Math.ceil(area.x + area.w));
  const y1 = Math.min(after.height, Math.ceil(area.y + area.h));
  const vw = Math.max(0, Math.min(after.width, rect.x + rect.w) - Math.max(0, rect.x));
  const vh = Math.max(0, Math.min(after.height, rect.y + rect.h) - Math.max(0, rect.y));
  const need = Math.round(2 * (vw + vh));
  if (vw < 1 || vh < 1) return { visible: false, changed: 0, need };
  const skip = previous && !overlaps(previous, rect) ? grow(previous, RING_GROW) : null;
  const core = grow(rect, -RING_GROW);
  let changed = 0;
  let band = 0;
  let skipped = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const ring = !inside(core, x, y);
      if (ring) band++;
      if (skip && inside(skip, x, y)) {
        if (ring) skipped++;
        continue;
      }
      const i = (y * after.width + x) * after.bpp;
      const l1 = luminance(before, i);
      const l2 = luminance(after, i);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      if (ratio >= RING_CONTRAST) changed++;
    }
  }
  const fair = band === 0 ? need : Math.round((need * (band - skipped)) / band);
  return { visible: changed >= fair, changed, need: fair };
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
      if (/^Input\.(dispatchMouse|dispatchTouch|dispatchDrag|emulateTouch|synthesize)/.test(method))
        throw new Error("keyboard-only bench refused " + method);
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
    ".webmanifest": "application/manifest+json",
    ".wasm": "application/wasm",
  };
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    let file = resolveServedPath(dist, url.pathname);
    if (file === null) return res.writeHead(403).end();
    if (existsSync(file) && statSync(file).isDirectory()) file = path.join(file, "index.html");
    if (!existsSync(file)) {
      if (path.extname(url.pathname) === "") file = path.join(dist, "index.html");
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
    await sleep(120);
  }
};

const fail = (message) => {
  throw new Error(message);
};
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// ---------------------------------------------------------------------------
// One keyboard session

async function openSession(env, task) {
  const { browser, origin, scratch } = env;
  const cleanup = [];
  const state = { downloads: [], choosers: [], exceptions: [] };
  const { browserContextId } = await browser.send("Target.createBrowserContext", {
    disposeOnDetach: true,
  });
  cleanup.push(() =>
    browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {}),
  );
  const downloadDir = path.join(scratch, "downloads", task.id);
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
  const off = browser.on(async (method, params, sid) => {
    try {
      if (method === "Browser.downloadWillBegin" && params.frameId === targetId)
        state.downloads.push({ guid: params.guid, name: params.suggestedFilename, done: false });
      else if (method === "Browser.downloadProgress" && params.state === "completed") {
        const d = state.downloads.find((x) => x.guid === params.guid);
        if (d) d.done = true;
      }
      if (sid !== sessionId) return;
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
      if (method === "Page.fileChooserOpened") state.choosers.push(params);
      if (method === "Runtime.exceptionThrown")
        state.exceptions.push(
          params.exceptionDetails?.exception?.description?.split("\n")[0] ??
            params.exceptionDetails?.text,
        );
    } catch {
      // The session closed mid-request.
    }
  });
  cleanup.push(off);

  const send = (method, params = {}) => browser.send(method, params, sessionId);
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails)
      throw new Error(
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
      );
    return result.result.value;
  };
  const kb = (call) => evaluate(PAGE_HELPERS + ";window.__kb." + call);
  const viewport = task.phone ? PHONE : DESKTOP;

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("Network.setBypassServiceWorker", { bypass: true });
  await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await send("Emulation.setDeviceMetricsOverride", {
    ...viewport,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await send("Page.setInterceptFileChooserDialog", { enabled: true });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: CLIPBOARD_PROBE });
  await send("Page.navigate", { url: origin + "/" });

  const s = {
    task,
    state,
    downloadDir,
    kb,
    evaluate,
    send,
    keys: [],
    stops: [],
    shot: null,
    lastActive: null,
    async settle() {
      await evaluate(
        "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, " +
          SETTLE_MS +
          "))))",
      );
    },
    async screenshot() {
      const { data } = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
      const bytes = Buffer.from(data, "base64");
      return { ...decodePng(bytes), bytes };
    },
    async raw(combo) {
      const event = keyEvent(combo);
      s.keys.push(combo);
      await send("Input.dispatchKeyEvent", {
        type: event.text === undefined ? "rawKeyDown" : "keyDown",
        ...event,
      });
      if (
        event.text !== undefined &&
        event.text !== "\r" &&
        event.text.length === 1 &&
        event.key === event.text
      )
        await send("Input.dispatchKeyEvent", { type: "char", ...event });
      await send("Input.dispatchKeyEvent", { type: "keyUp", ...event, text: undefined });
    },
    /** Press a key; when focus lands on a new element, measure its focus indicator. */
    async press(combo, { measure = true } = {}) {
      if (!measure) {
        await s.raw(combo);
        s.shot = null;
        return null;
      }
      const before = s.shot ?? (await s.screenshot());
      const prev = await kb("active()");
      await s.raw(combo);
      await s.settle();
      let after = await s.screenshot();
      const active = await kb("active()");
      if (active !== null && (prev === null || prev.id !== active.id)) {
        const page = await kb("page()");
        let ring = ringVisible(before, after, active.rect, prev?.rect ?? null);
        if (!ring.visible) {
          // Focus can come back at the end of a closing animation (a dialog's return focus).
          await sleep(RING_LATE_MS);
          const late = await s.screenshot();
          const still = await kb("active()");
          if (still?.id === active.id) {
            after = late;
            ring = ringVisible(before, after, active.rect, prev?.rect ?? null);
          }
        }
        if (!ring.visible && env.shots) {
          const stem = path.join(env.shots, task.id + "-" + s.stops.length);
          writeFileSync(stem + "-before.png", before.bytes);
          writeFileSync(stem + "-after.png", after.bytes);
        }
        s.stops.push({
          key:
            page.kind +
            (page.menu ? "/menu" : "") +
            (page.dialog.length ? "/dialog" : "") +
            " " +
            active.role +
            ' "' +
            active.name +
            '"',
          rect: active.rect,
          ...ring,
        });
      }
      s.shot = after;
      return active;
    },
    /** Type into the focused text field. */
    async type(text) {
      for (const ch of text) await s.raw(ch);
      s.shot = null;
      await s.settle();
    },
    async active() {
      return kb("active()");
    },
    async page() {
      return kb("page()");
    },
    async record(wait = 450) {
      await sleep(wait);
      return kb("record()");
    },
    async close() {
      for (const fn of cleanup.toReversed()) await fn();
    },
  };
  if (
    !(await waitFor(
      () =>
        kb("page()")
          .then((p) => p.app === "idle")
          .catch(() => false),
      20_000,
    ))
  )
    fail("Home never loaded");
  await s.settle();
  return s;
}

// ---------------------------------------------------------------------------
// Keyboard moves a person makes

const named = (re) => (a) => re.test(a.name);

async function tabTo(s, match, what, { back = false, max = TAB_MAX } = {}) {
  for (let i = 0; i < max; i++) {
    const a = await s.press(back ? "Shift+Tab" : "Tab");
    if (a !== null && !a.disabled && match(a)) return a;
  }
  return fail("Tab never reached " + what);
}

/** Tab into a toggle or radio group, arrow to the item, press Enter. */
async function pick(s, groupRe, itemRe, what) {
  let a = await tabTo(s, (x) => groupRe.test(x.group), what + " group");
  for (let i = 0; i < 14 && !itemRe.test(a.name); i++) a = (await s.press("ArrowRight")) ?? a;
  if (!itemRe.test(a.name)) fail("arrows never reached " + what);
  await s.press("Enter");
  return a;
}

async function chooseTool(s, re, what) {
  const a = await tabTo(s, (x) => re.test(x.name) && x.pressed !== null, what + " tool");
  if (a.pressed !== "true") await s.press("Enter");
  const now = await s.active();
  if (now?.pressed !== "true") fail(what + " tool did not turn on");
}

async function openSample(s, kind) {
  await tabTo(
    s,
    named(kind === "image" ? /Crop · Draw · Frame/ : /Trim · Speed · Audio/),
    kind + " sample",
  );
  await s.press("Enter");
  if (!(await waitFor(() => s.kb("ready()"), 30_000))) fail(kind + " sample never became ready");
  const rec = await waitFor(() => s.kb("record()"), 5_000);
  if (rec?.meta?.kind !== kind) fail(kind + " sample did not open");
  s.shot = null;
  await s.settle();
  return rec;
}

/** Contract: a focusable surface in the image stage that names Enter adds the active tool's item. */
async function insert(s) {
  await tabTo(s, (a) => a.inStage && /\benter\b/i.test(a.name + " " + a.desc), "drawing surface");
  await s.press("Enter");
}

async function seek(s, t) {
  let a = await tabTo(s, (x) => x.role === "slider" && x.name === "Timeline", "Timeline");
  for (let i = 0; i < 400; i++) {
    const v = Number(a?.valuenow);
    if (near(v, t, FRAME / 2 + 1e-3)) return v;
    await s.press(v < t ? "ArrowRight" : "ArrowLeft", { measure: false });
    await sleep(15);
    a = await s.active();
    if (a?.name !== "Timeline") fail("seeking moved focus off the Timeline");
  }
  return fail("could not seek to " + t);
}

const kept = (segments) => {
  const live = segments.filter((x) => !x.deleted);
  return { start: Math.min(...live.map((x) => x.start)), end: Math.max(...live.map((x) => x.end)) };
};

async function anno(s, kind) {
  const rec = await waitFor(async () => {
    const r = await s.record(0);
    return r?.state?.annotations?.length === 1 ? r : null;
  }, 4_000);
  const a = rec?.state?.annotations?.[0];
  if (a?.kind !== kind)
    fail(
      "no " +
        kind +
        " was added (annotations: " +
        JSON.stringify(rec?.state?.annotations ?? null) +
        ")",
    );
  return { rec, a };
}

async function nudge(s, keyName, times) {
  for (let i = 0; i < times; i++) await s.press(keyName, { measure: false });
  await s.settle();
}

/** Tab walks the whole page and comes back to the first stop (or leaves the document). */
async function walk(s) {
  const page = await s.page();
  if (page.dialog.length > 0 || page.menu)
    fail("a dialog or menu is still open at the end of the task");
  const first = await s.kb("first()");
  const startedAtBody = (await s.active()) === null;
  for (let i = 1; i <= WALK_MAX; i++) {
    const a = await s.press("Tab");
    const back = a === null || (first !== null && a.id === first.id);
    if (back && !(i === 1 && startedAtBody)) return;
  }
  fail("focus trap: Tab never returned to the start of the page");
}

// ---------------------------------------------------------------------------
// Frozen task list

const TASKS = [
  {
    id: "open-sample-image",
    async run(s) {
      await openSample(s, "image");
    },
  },
  {
    id: "open-sample-video",
    async run(s) {
      await openSample(s, "video");
    },
  },
  {
    id: "open-file",
    async run(s, env) {
      await tabTo(s, named(/^Choose file$/), "Choose file");
      await s.press("Enter");
      const chooser = await waitFor(() => s.state.choosers[0], 5_000);
      if (!chooser) fail("Choose file opened no file picker");
      await s.send("DOM.setFileInputFiles", {
        files: [env.files.image],
        backendNodeId: chooser.backendNodeId,
      });
      if (!(await waitFor(() => s.kb("ready()"), 30_000))) fail("the chosen file never opened");
      const rec = await s.record();
      if (rec?.meta?.name !== path.basename(env.files.image)) fail("opened " + rec?.meta?.name);
      s.shot = null;
    },
  },
  {
    id: "open-recent",
    async run(s) {
      const opened = await openSample(s, "image");
      await chooseTool(s, /^Frame and background$/, "Frame");
      await tabTo(
        s,
        (a) => a.group === "Background" && a.role === "radio" && !/No frame|Custom/i.test(a.name),
        "a background swatch",
      );
      await s.press("Enter");
      if ((await s.record())?.state?.frame?.enabled !== true) fail("the frame did not turn on");
      await tabTo(s, named(/^Close file$/), "Close file");
      await s.press("Enter");
      if (!(await waitFor(() => s.page().then((p) => p.app === "idle"), 10_000)))
        fail("Close file did not go Home");
      await tabTo(s, named(/^Open .+, Image, edited /), "the Recent card");
      await s.press("Enter");
      if (!(await waitFor(() => s.kb("ready()"), 30_000))) fail("the recent project never opened");
      const rec = await s.record();
      if (rec?.id !== opened.id) fail("a different project opened");
      if (rec?.state?.frame?.enabled !== true) fail("the recent project lost its frame");
    },
  },
  {
    id: "draw-rectangle",
    async run(s) {
      await openSample(s, "image");
      await chooseTool(s, /^Rectangle$/, "Rectangle");
      await insert(s);
      const { a } = await anno(s, "rectangle");
      const r = a.rect;
      if (
        !(
          r &&
          r.width > 0.02 &&
          r.height > 0.02 &&
          r.x >= 0 &&
          r.y >= 0 &&
          r.x + r.width <= 1 &&
          r.y + r.height <= 1
        )
      )
        fail("the rectangle is not a box on the image: " + JSON.stringify(r));
      await nudge(s, "ArrowRight", 5);
      await nudge(s, "ArrowDown", 5);
      const moved = (await anno(s, "rectangle")).a.rect;
      if (!(moved.x > r.x && moved.y > r.y)) fail("arrows did not move the new rectangle");
      await s.press("Escape");
    },
  },
  {
    id: "draw-arrow",
    async run(s) {
      await openSample(s, "image");
      await chooseTool(s, /^Arrow$/, "Arrow");
      await insert(s);
      const { a } = await anno(s, "arrow");
      if (!(a.from && a.to && Math.hypot(a.to.x - a.from.x, a.to.y - a.from.y) > 0.05))
        fail("the arrow has no length: " + JSON.stringify(a));
      await nudge(s, "ArrowLeft", 5);
      const moved = (await anno(s, "arrow")).a;
      if (!(moved.from.x < a.from.x && moved.to.x < a.to.x))
        fail("arrows did not move the new arrow");
      await s.press("Escape");
    },
  },
  {
    id: "draw-pen",
    async run(s) {
      await openSample(s, "image");
      await chooseTool(s, /^Pen$/, "Pen");
      await insert(s);
      const { a } = await anno(s, "pen");
      const pts = a.points ?? [];
      const xs = pts.map((p) => p.x);
      const ys = pts.map((p) => p.y);
      if (
        pts.length < 2 ||
        Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys) < 0.02
      )
        fail("the stroke has no extent: " + JSON.stringify(pts));
      await nudge(s, "ArrowUp", 5);
      const moved = (await anno(s, "pen")).a.points;
      if (!(moved[0].y < pts[0].y)) fail("arrows did not move the new stroke");
      await s.press("Escape");
    },
  },
  {
    id: "place-text",
    async run(s) {
      await openSample(s, "image");
      await chooseTool(s, /^Text$/, "Text");
      await insert(s);
      const field = await s.active();
      if (field?.tag !== "textarea" && field?.role !== "textbox")
        fail("Enter did not open a text field");
      await s.type("Hi");
      await s.press("Enter");
      const { a } = await anno(s, "text");
      if (a.text !== "Hi") fail("the text reads " + JSON.stringify(a.text));
    },
  },
  {
    id: "move-text",
    async run(s) {
      await openSample(s, "image");
      await chooseTool(s, /^Text$/, "Text");
      await insert(s);
      await s.type("Move me");
      await s.press("Enter");
      const { a } = await anno(s, "text");
      await nudge(s, "ArrowRight", 5);
      await nudge(s, "ArrowDown", 5);
      const moved = (await anno(s, "text")).a;
      if (!(moved.at.x > a.at.x && moved.at.y > a.at.y)) fail("arrows did not move the new text");
      if (moved.text !== "Move me") fail("moving changed the text");
      await s.press("Escape");
    },
  },
  {
    id: "crop-16-9",
    async run(s) {
      await openSample(s, "image");
      await chooseTool(s, /^Crop$/, "Crop");
      await pick(s, /^Aspect ratio$/, /^16:9$/, "16:9");
      await tabTo(s, named(/^Done$/), "Done");
      await s.press("Enter");
      const rec = await s.record();
      const crop = rec?.state?.crop;
      if (!crop) fail("no crop was saved");
      const size = await s.kb("naturalSize()");
      const ratio = (crop.width * size.w) / (crop.height * size.h);
      if (!near(ratio, 16 / 9, (16 / 9) * 0.01))
        fail("the saved crop is " + ratio.toFixed(3) + ":1, not 16:9");
      if (rec.state.tool === "crop") fail("Done did not finish the crop");
    },
  },
  {
    id: "redact-box",
    async run(s) {
      await openSample(s, "image");
      await chooseTool(s, /^Redact$/, "Redact");
      await insert(s);
      const rec = await waitFor(async () => {
        const r = await s.record(0);
        return r?.state?.redactions?.length === 1 ? r : null;
      }, 4_000);
      if (!rec) fail("no redaction box was added");
      const box = rec.state.redactions[0].rect;
      await nudge(s, "ArrowRight", 3);
      const moved = (await s.record()).state.redactions[0].rect;
      if (!(moved.x > box.x)) fail("arrows did not move the new box");
      await pick(s, /^Redaction style$/, /^Blackout$/, "Blackout");
      const after = await s.record();
      if (after?.state?.redactions?.length !== 1 || after.state.redactions[0].style !== "blackout")
        fail("the box style is " + after?.state?.redactions?.[0]?.style);
    },
  },
  {
    id: "frame",
    async run(s) {
      await openSample(s, "image");
      await chooseTool(s, /^Frame and background$/, "Frame");
      const swatch = await tabTo(
        s,
        (a) => a.group === "Background" && a.role === "radio" && !/No frame|Custom/i.test(a.name),
        "a background swatch",
      );
      await s.press("Enter");
      const rec = await s.record();
      if (rec?.state?.frame?.enabled !== true)
        fail("the frame did not turn on with " + swatch.name);
      const padding = rec.state.frame.padding;
      await tabTo(
        s,
        (a) => a.role === "slider" && /padding/i.test(a.name + " " + a.group),
        "Padding",
      );
      await nudge(s, "ArrowRight", 3);
      const after = await s.record();
      if (!(after.state.frame.padding > padding)) fail("arrows did not change the padding");
    },
  },
  {
    id: "undo-redo",
    async run(s) {
      await openSample(s, "image");
      await chooseTool(s, /^Frame and background$/, "Frame");
      await tabTo(
        s,
        (a) => a.group === "Background" && a.role === "radio" && !/No frame|Custom/i.test(a.name),
        "a background swatch",
      );
      await s.press("Enter");
      const framed = async (want, how) => {
        const ok = await waitFor(
          async () => (await s.record(0))?.state?.frame?.enabled === want,
          3_000,
        );
        if (!ok) fail(how + " did not " + (want ? "restore" : "remove") + " the frame");
      };
      await framed(true, "Enter on a swatch");
      await s.press("Ctrl+Z");
      await framed(false, "Ctrl+Z");
      await s.press("Ctrl+Shift+Z");
      await framed(true, "Ctrl+Shift+Z");
      await tabTo(s, named(/^Undo$/), "Undo");
      await s.press("Enter");
      await framed(false, "the Undo button");
      await tabTo(s, named(/^Redo$/), "Redo");
      await s.press("Enter");
      await framed(true, "the Redo button");
    },
  },
  {
    id: "export-image-format",
    async run(s) {
      await openSample(s, "image");
      await tabTo(s, named(/^Export format$/), "Export format");
      await s.press("Enter");
      if (!(await waitFor(() => s.page().then((p) => p.menu), 3_000)))
        fail("Enter did not open the format menu");
      let a = await s.active();
      for (let i = 0; i < 6 && !/Export JPEG/.test(a?.name ?? ""); i++)
        a = await s.press("ArrowDown");
      if (!/Export JPEG/.test(a?.name ?? "")) fail("arrows never reached Export JPEG");
      await s.press("Enter");
      const file = await waitFor(() => {
        const d = s.state.downloads.find((x) => x.done);
        if (!d) return null;
        const bytes = readFileSync(path.join(s.downloadDir, d.guid));
        return { name: d.name, ok: bytes.length > 0 && MAGIC.jpg(bytes) };
      }, 30_000);
      if (!file?.ok) fail("no JPEG downloaded (" + (file?.name ?? "nothing") + ")");
      if ((await s.page()).menu) fail("the menu stayed open");
    },
  },
  {
    id: "copy-image",
    async run(s) {
      await openSample(s, "image");
      await tabTo(s, named(/^Copy image$/), "Copy image");
      await s.press("Enter");
      if (!(await waitFor(() => s.page().then((p) => p.clipWrites > 0), 15_000)))
        fail("nothing was copied");
    },
  },
  {
    id: "video-trim",
    async run(s) {
      await openSample(s, "video");
      await seek(s, 1);
      await chooseTool(s, /^Trim$/, "Trim");
      await tabTo(s, named(/^Set in$/), "Set in");
      await s.press("Enter");
      await seek(s, 3);
      await tabTo(s, named(/^Set out$/), "Set out");
      await s.press("Enter");
      const segs = (await s.record())?.state?.segments ?? [];
      const k = kept(segs);
      if (!(near(k.start, 1, FRAME + 0.01) && near(k.end, 3, FRAME + 0.01)))
        fail("kept " + k.start.toFixed(3) + "-" + k.end.toFixed(3) + " s, not 1-3 s");
    },
  },
  {
    id: "video-split",
    async run(s) {
      await openSample(s, "video");
      await seek(s, 2);
      await tabTo(s, named(/^Split at playhead$/), "Split at playhead");
      await s.press("Enter");
      const segs = (await s.record())?.state?.segments ?? [];
      if (segs.length !== 2) fail(segs.length + " segments, expected 2");
      if (!near(segs[0].end, 2, FRAME + 0.01)) fail("split at " + segs[0].end + " s, not 2 s");
    },
  },
  {
    id: "video-speed",
    async run(s) {
      await openSample(s, "video");
      await seek(s, 2);
      await tabTo(s, named(/^Split at playhead$/), "Split at playhead");
      await s.press("Enter");
      await seek(s, 3);
      await chooseTool(s, /^Speed$/, "Speed");
      await pick(s, /^Apply to$/, /^Clip 2\b/, "Clip 2");
      await pick(s, /speed$/i, /^2×$/, "2×");
      const rec = await s.record();
      const segs = rec?.state?.segments ?? [];
      const at = (t) => segs.find((x) => !x.deleted && x.start <= t && t < x.end);
      if (at(3)?.speed !== 2) fail("clip 2 speed is " + at(3)?.speed);
      if ((at(1)?.speed ?? 1) !== 1 || rec.state.speed !== 1)
        fail("the speed change spilled onto clip 1 or the whole video");
    },
  },
  {
    id: "video-crop",
    async run(s) {
      await openSample(s, "video");
      await chooseTool(s, /^Crop and transform$/, "Crop and transform");
      await pick(s, /^Crop aspect ratio$/, /^1:1$/, "1:1");
      const rec = await s.record();
      if (rec?.state?.cropEnabled !== true || rec.state.cropAspect !== "1:1")
        fail("crop is " + rec?.state?.cropEnabled + " at " + rec?.state?.cropAspect);
      const crop = rec.state.crop;
      await tabTo(s, (a) => /^Crop area/i.test(a.name) && a.role !== "output", "the crop area");
      await nudge(s, "ArrowRight", 3);
      const moved = (await s.record()).state.crop;
      if (!(moved.x > crop.x)) fail("arrows did not move the crop");
      if (!near(moved.width, crop.width, 1e-6) || !near(moved.height, crop.height, 1e-6))
        fail("moving resized the crop");
    },
  },
  {
    id: "video-export",
    async run(s) {
      await openSample(s, "video");
      const button = await tabTo(s, named(/^Export (MP4|WebM)$/), "the Export button");
      const ext = button.name.slice("Export ".length).toLowerCase();
      await s.press("Enter");
      const file = await waitFor(() => {
        const d = s.state.downloads.find((x) => x.done);
        if (!d) return null;
        const bytes = readFileSync(path.join(s.downloadDir, d.guid));
        return {
          name: d.name,
          ok: d.name.toLowerCase().endsWith("." + ext) && bytes.length > 0 && MAGIC[ext](bytes),
        };
      }, 90_000);
      if (!file?.ok) fail("no " + ext + " downloaded (" + (file?.name ?? "nothing") + ")");
      if (!(await waitFor(() => s.kb("ready()"), 10_000)))
        fail("the editor did not come back after export");
      s.shot = null;
    },
  },
  {
    id: "menu-video-format",
    async run(s) {
      await openSample(s, "video");
      await tabTo(s, named(/^Export format$/), "Export format");
      await s.press("Enter");
      if (!(await waitFor(() => s.page().then((p) => p.menu), 3_000)))
        fail("Enter did not open the format menu");
      let a = await s.active();
      for (let i = 0; i < 6 && !otherFormat(a); i++) a = await s.press("ArrowDown");
      if (!otherFormat(a)) fail("arrows never reached the other format");
      const format = a.name;
      await s.press("Enter");
      const rec = await waitFor(async () => {
        const r = await s.record(0);
        return r?.state?.exportFormat === format.toLowerCase() ? r : null;
      }, 3_000);
      if (!rec) fail("the format did not change to " + format);
      if ((await s.page()).menu) await s.press("Escape");
      if ((await s.page()).menu) fail("Escape did not close the menu");
      const back = await s.active();
      if (back?.name !== "Export format")
        fail("focus went to " + (back?.name ?? "the page") + ", not the menu button");
      if (!(await s.kb("find('button', '^Export " + format + "$')")))
        fail("the export button does not say " + format);
    },
  },
  {
    id: "menu-more",
    async run(s) {
      await openSample(s, "image");
      await tabTo(s, named(/^More$/), "More");
      await s.press("Enter");
      if (!(await waitFor(() => s.page().then((p) => p.menu), 3_000)))
        fail("Enter did not open More");
      const seen = new Set();
      for (let i = 0; i < 8; i++) {
        const a = await s.press("ArrowDown");
        if (!a?.inMenu) fail("ArrowDown left the menu");
        seen.add(a.name);
      }
      if (![...seen].some((n) => /Open another file/.test(n)))
        fail("More has no Open another file item");
      await s.press("Escape");
      if ((await s.page()).menu) fail("Escape did not close More");
      const back = await s.active();
      if (back?.name !== "More") fail("focus went to " + (back?.name ?? "the page") + ", not More");
    },
  },
  {
    id: "dialog-shortcuts",
    async run(s) {
      await openSample(s, "image");
      await tabTo(s, named(/^Keyboard shortcuts$/), "Keyboard shortcuts");
      await s.press("Enter");
      if (
        !(await waitFor(
          () => s.page().then((p) => p.dialog.some((n) => /Keyboard shortcuts/.test(n))),
          3_000,
        ))
      )
        fail("Enter did not open the sheet");
      for (let i = 0; i < 6; i++) {
        const a = await s.press("Tab");
        if (!a?.inDialog) fail("Tab left the open sheet");
      }
      await s.press("Escape");
      if (!(await waitFor(() => s.page().then((p) => p.dialog.length === 0), 3_000)))
        fail("Escape did not close the sheet");
      const back = await s.active();
      if (back?.name !== "Keyboard shortcuts")
        fail("focus went to " + (back?.name ?? "the page") + ", not the sheet button");
      await s.press("?");
      if (
        !(await waitFor(
          () => s.page().then((p) => p.dialog.some((n) => /Keyboard shortcuts/.test(n))),
          3_000,
        ))
      )
        fail("? did not open the sheet");
      await s.press("Escape");
      if (!(await waitFor(() => s.page().then((p) => p.dialog.length === 0), 3_000)))
        fail("Escape did not close the sheet");
    },
  },
  {
    id: "popover-custom-background",
    async run(s) {
      await openSample(s, "image");
      await chooseTool(s, /^Frame and background$/, "Frame");
      await tabTo(s, named(/^Custom background$/), "Custom background");
      await s.press("Enter");
      if (!(await waitFor(() => s.page().then((p) => p.dialog.length > 0), 3_000)))
        fail("Enter did not open the popover");
      let a = await s.active();
      if (a?.group !== "Fill") a = await tabTo(s, (x) => x.group === "Fill", "the Fill group");
      for (let i = 0; i < 3 && a?.name !== "Solid"; i++) a = await s.press("ArrowRight");
      if (a?.name !== "Solid") fail("arrows never reached Solid");
      await s.press("Enter");
      const rec = await s.record();
      if (rec?.state?.frame?.preset !== "custom" || rec.state.frame.customMode !== "solid")
        fail("frame is " + rec?.state?.frame?.preset + "/" + rec?.state?.frame?.customMode);
      await s.press("Escape");
      if (!(await waitFor(() => s.page().then((p) => p.dialog.length === 0), 3_000)))
        fail("Escape did not close the popover");
      const back = await s.active();
      if (back?.name !== "Custom background")
        fail("focus went to " + (back?.name ?? "the page") + ", not Custom background");
    },
  },
  {
    id: "phone-image",
    phone: true,
    async run(s) {
      await openSample(s, "image");
      await chooseTool(s, /^Box, rectangle$/, "Box");
      await insert(s);
      await anno(s, "rectangle");
      await s.press("Escape");
    },
  },
  {
    id: "phone-video",
    phone: true,
    async run(s) {
      await openSample(s, "video");
      await seek(s, 2);
      await tabTo(s, (a) => a.name.startsWith("Split"), "Split");
      await s.press("Enter");
      const segs = (await s.record())?.state?.segments ?? [];
      if (segs.length !== 2) fail(segs.length + " segments after split, expected 2");
    },
  },
];

const FROZEN_IDS =
  "open-sample-image open-sample-video open-file open-recent draw-rectangle draw-arrow draw-pen " +
  "place-text move-text crop-16-9 redact-box frame undo-redo export-image-format copy-image " +
  "video-trim video-split video-speed video-crop video-export menu-video-format menu-more " +
  "dialog-shortcuts popover-custom-background phone-image phone-video";

async function runTask(env, task) {
  const s = await openSession(env, task);
  try {
    await task.run(s, env);
    await walk(s);
    const hidden = s.stops.filter((x) => !x.visible);
    if (hidden.length > 0)
      return {
        status: "fail",
        detail: "no visible focus on " + hidden.map((x) => x.key).join(", "),
        s,
      };
    return { status: "pass", detail: s.stops.length + " stops, " + s.keys.length + " keys", s };
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message.split("\n")[0] : String(cause);
    return { status: "fail", detail, s };
  } finally {
    if (env.shots && s.shot === null) s.shot = await s.screenshot().catch(() => null);
    if (env.shots) {
      const { data } = await s
        .send("Page.captureScreenshot", { format: "png" })
        .catch(() => ({ data: "" }));
      if (data) writeFileSync(path.join(env.shots, task.id + ".png"), Buffer.from(data, "base64"));
    }
    await s.close();
  }
}

// ---------------------------------------------------------------------------

const arg = (name) =>
  process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null;

async function main() {
  const ids = TASKS.map((t) => t.id).join(" ");
  if (ids !== FROZEN_IDS) {
    console.warn("Task list differs from the frozen list");
    process.stdout.write("SCORE 999 (TASKS)\n");
    return 2;
  }
  const only = arg("--only") === null ? null : new RegExp(arg("--only"));
  const jsonOut = arg("--json");
  const shots = arg("--shots");
  if (shots) mkdirSync(shots, { recursive: true });
  const chromePath = findChrome();
  if (chromePath === null)
    throw new Error("No Chromium found. Set CHROME_PATH or run npx playwright install chromium.");

  const scratch = mkdtempSync(path.join(tmpdir(), "keyboard-tasks-"));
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
  const env = {
    browser,
    origin,
    scratch,
    shots,
    files: { image: path.join(fixtures, "canary.png") },
  };

  const selected = TASKS.filter((t) => only === null || only.test(t.id));
  const rows = Array.from({ length: selected.length });
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < selected.length) {
        const i = next++;
        const task = selected[i];
        const started = Date.now();
        let row;
        try {
          row = await withTimeout(runTask(env, task), TASK_TIMEOUT_MS, task.id);
        } catch (cause) {
          row = {
            status: "fail",
            detail: cause instanceof Error ? cause.message.split("\n")[0] : String(cause),
          };
        }
        const stops = row.s?.stops ?? [];
        rows[i] = {
          id: task.id,
          status: row.status,
          detail: row.detail,
          stops,
          ms: Date.now() - started,
        };
        console.warn(
          (row.status === "pass" ? "pass  " : "FAIL  ") + task.id + "  [" + row.detail + "]",
        );
      }
    }),
  );

  const failed = rows.filter((r) => r.status !== "pass").length + (TASKS.length - selected.length);
  const hidden = new Map();
  for (const r of rows) for (const stop of r.stops) if (!stop.visible) hidden.set(stop.key, stop);
  const score = failed + hidden.size;
  if (jsonOut)
    writeFileSync(
      jsonOut,
      JSON.stringify(
        {
          browser: browserVersion,
          tasks: TASKS.length,
          run: selected.length,
          failed,
          invisible: [...hidden.values()],
          score,
          rows,
        },
        null,
        2,
      ),
    );
  console.warn(
    "\n" +
      browserVersion +
      ": " +
      TASKS.length +
      " tasks, " +
      failed +
      " failed, " +
      hidden.size +
      " focus stops with no visible indicator",
  );
  for (const [k, stop] of hidden)
    console.warn("  invisible  " + k + "  (" + stop.changed + "/" + stop.need + " px)");
  process.stdout.write("SCORE " + score + "\n");
  return 0;
}

withTimeout(main(), TOTAL_TIMEOUT_MS, "Bench").then(
  (code) => process.exit(code),
  (cause) => {
    console.error(cause instanceof Error ? cause.stack : cause);
    process.stdout.write("SCORE 999 (ERROR)\n");
    process.exit(2);
  },
);
