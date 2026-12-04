#!/usr/bin/env node
/**
 * Accessibility matrix: axe-core at WCAG 2.2 AA in every reachable state of the app.
 *
 *   node apps/web/bench/axe-matrix.mjs [--holdout] [--only <regex>] [--dist <dir>] [--out <dir>]
 *
 * Builds the production bundle (or serves --dist), then opens each state in headless Chromium in
 * its own browser context: Home, each image and video tool, every menu, dialog, toast, tooltip
 * and popover the app shows, at 320, 390 and 1440 px wide, in light and dark. Phone widths run
 * with touch emulation, so `pointer: coarse` styles apply as on a phone. Motion is reduced and
 * running animations are awaited, so axe sees each state at rest.
 *
 * Score: SCORE <n> = the sum over states of each violation node times its impact weight
 * (critical 4, serious 3, moderate 2, minor 1). A state that can't be reached, or whose axe run
 * throws, adds UNREACHED (50). Lower is better; the target is 0. A state not run (--only) counts
 * as unreached. The state list, the axe version, the Chromium build and a SHA-256 of this file and
 * axe-parity.mjs are frozen in axe-matrix.frozen.json; a run whose list or scorer differs exits 2
 * with SCORE 999.
 *
 * Each state asserts its destination before axe runs (the tool is pressed, the shape was drawn,
 * the popover, menu, tooltip or toast is showing), so a step that silently does nothing counts as
 * unreached instead of scoring the previous screen. Tooltips are desktop-only: phones show
 * labeled tool tiles instead. The helpers and axe run in an isolated JavaScript world, so page
 * scripts can't change what they report.
 *
 * --holdout runs the held-out states instead (a tablet width, and states the main list leaves
 * out). They check that fixes generalize; they are not for climbing.
 *
 * --out <dir> writes results.json (every violation with its targets) and shots/<state>.png, a
 * screenshot taken after axe with the caret hidden, for the visual parity check (axe-parity.mjs).
 *
 * Chromium: Playwright's chrome-headless-shell build 1255 (Chrome for Testing 159.0.8154.6).
 */
import { spawn } from "node:child_process";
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
const frozenPath = path.join(here, "axe-matrix.frozen.json");
const frozen = JSON.parse(readFileSync(frozenPath, "utf8"));

const STATE_TIMEOUT_MS = 90_000;
const TOTAL_TIMEOUT_MS = 30 * 60_000;
const CONCURRENCY = 6;
const UNREACHED = 50;
const WEIGHT = { critical: 4, serious: 3, moderate: 2, minor: 1 };
const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const VIEWPORTS = [
  { name: "320", width: 320, height: 568, phone: true },
  { name: "390", width: 390, height: 844, phone: true },
  { name: "1440", width: 1440, height: 900, phone: false },
];
const HOLDOUT_VIEWPORTS = [{ name: "768", width: 768, height: 1024, phone: false }];
const MODES = ["light", "dark"];

// ---------------------------------------------------------------------------
// Browser plumbing

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const pinned = path.join(
    homedir(),
    ".cache",
    "ms-playwright",
    "chromium_headless_shell-" + frozen.playwrightBuild,
    "chrome-headless-shell-linux64",
    "chrome-headless-shell",
  );
  return existsSync(pinned) ? pinned : null;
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
const fail = (message) => {
  throw new Error(message);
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

// ---------------------------------------------------------------------------
// In-page reads (serialized into the page)

function pageHelpers() {
  if (window.__ax) return;
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05;
  };
  const text = (el) => (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ");
  const name = (el) => {
    const label = el.getAttribute("aria-label");
    if (label && label.trim()) return label.trim();
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const t = by
        .split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map(text)
        .join(" ")
        .trim();
      if (t) return t;
    }
    return text(el) || (el.getAttribute("title") || "").trim();
  };
  const find = (selector, pattern, flags) =>
    [...document.querySelectorAll(selector)].find(
      (e) => visible(e) && new RegExp(pattern, flags).test(name(e)),
    ) || null;
  window.__ax = {
    center: (selector, pattern, flags) => {
      const el = find(selector, pattern, flags);
      if (!el) return null;
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
      const r = el.getBoundingClientRect();
      return {
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
        w: r.width,
        h: r.height,
        disabled: Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true",
      };
    },
    present: (selector, pattern, flags) => find(selector, pattern, flags) !== null,
    app: () => {
      const root = document.querySelector(".app-root");
      return root ? root.getAttribute("data-state") : null;
    },
    ready: () => {
      const b = [
        ...document.querySelectorAll('button[aria-label^="Export "], button[aria-label="Save"]'),
      ].find((x) => x.getAttribute("aria-label") !== "Export format" && visible(x));
      return Boolean(b && !b.disabled);
    },
    settle: () =>
      new Promise((resolve) => {
        const done = () =>
          requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 150)));
        const running = document
          .getAnimations()
          .filter(
            (a) =>
              a.playState === "running" &&
              a.effect &&
              a.effect.getComputedTiming().iterations !== Infinity,
          );
        if (running.length === 0) return done();
        Promise.race([
          Promise.all(running.map((a) => a.finished.catch(() => {}))),
          new Promise((r) => setTimeout(r, 3000)),
        ]).then(done);
      }),
  };
}
const PAGE_HELPERS = "(" + pageHelpers.toString() + ")()";
const reArgs = (re) => JSON.stringify(re.source) + ", " + JSON.stringify(re.flags);

// ---------------------------------------------------------------------------
// Keys

const MODIFIERS = { Alt: 1, Ctrl: 2, Meta: 4, Shift: 8 };
const NAMED = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Escape: { code: "Escape", keyCode: 27 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  "?": { key: "?", code: "Slash", keyCode: 191, text: "?", shift: true },
};

function keyEvent(combo) {
  const parts = combo === "?" ? ["?"] : combo.split("+");
  const last = parts.pop();
  let modifiers = 0;
  for (const m of parts) modifiers |= MODIFIERS[m] ?? fail("unknown modifier " + m);
  const plain = (modifiers & (MODIFIERS.Ctrl | MODIFIERS.Meta | MODIFIERS.Alt)) === 0;
  const named = NAMED[last];
  if (named) {
    if (named.shift) modifiers |= MODIFIERS.Shift;
    return {
      key: named.key ?? last,
      code: named.code,
      windowsVirtualKeyCode: named.keyCode,
      modifiers,
      text: plain ? named.text : undefined,
    };
  }
  if (last.length !== 1) fail("unknown key " + last);
  const upper = last.toUpperCase();
  return {
    key: last,
    code: "Key" + upper,
    windowsVirtualKeyCode: upper.charCodeAt(0),
    modifiers,
    text: plain ? last : undefined,
  };
}

// ---------------------------------------------------------------------------
// One state in its own browser context

async function openState(env, state, viewport, mode) {
  const { browser, origin } = env;
  const cleanup = [];
  const errors = [];
  const choosers = [];
  let world = null;
  try {
    const { browserContextId } = await browser.send("Target.createBrowserContext", {
      disposeOnDetach: true,
    });
    cleanup.push(() =>
      browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {}),
    );
    await browser.send("Browser.setDownloadBehavior", { behavior: "deny", browserContextId });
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
      if (sid !== sessionId) return;
      try {
        if (method === "Fetch.requestPaused") {
          const url = params.request.url;
          if (!url.startsWith(origin) || new URL(url).pathname === "/sw.js")
            return await browser.send(
              "Fetch.failRequest",
              { requestId: params.requestId, errorReason: "BlockedByClient" },
              sid,
            );
          return await browser.send("Fetch.continueRequest", { requestId: params.requestId }, sid);
        }
        if (method === "Page.frameNavigated" && !params.frame.parentId) world = null;
        if (method === "Page.fileChooserOpened") choosers.push(params);
        if (method === "Runtime.exceptionThrown")
          errors.push(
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
      if (world === null) {
        const { frameTree } = await send("Page.getFrameTree");
        ({ executionContextId: world } = await send("Page.createIsolatedWorld", {
          frameId: frameTree.frame.id,
          worldName: "axe-matrix",
        }));
      }
      const result = await send("Runtime.evaluate", {
        expression,
        contextId: world,
        awaitPromise: true,
        returnByValue: true,
      });
      if (result.exceptionDetails)
        throw new Error(
          result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
        );
      return result.result.value;
    };
    const ax = (call) => evaluate(PAGE_HELPERS + ";window.__ax." + call);
    const waitFor = async (predicate, ms, what) => {
      const end = Date.now() + ms;
      for (;;) {
        const value = await predicate().catch(() => null);
        if (value) return value;
        if (Date.now() > end) return fail(what + " never appeared");
        await sleep(100);
      }
    };

    await send("Page.enable");
    await send("Runtime.enable");
    await send("Network.enable");
    await send("Network.setBypassServiceWorker", { bypass: true });
    await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await send("Emulation.setDeviceMetricsOverride", {
      width: viewport.width,
      height: viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    if (viewport.phone)
      await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: mode },
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    });
    await send("Page.setInterceptFileChooserDialog", { enabled: true });
    const visits = state.starPrompt ? 1 : 0;
    await send("Page.addScriptToEvaluateOnNewDocument", {
      source:
        "try { localStorage.setItem('edit-here:color-mode', " +
        JSON.stringify(mode) +
        "); if (!localStorage.getItem('edit-here:star-prompt')) localStorage.setItem('edit-here:star-prompt', " +
        JSON.stringify(JSON.stringify({ visits, dismissed: false })) +
        "); } catch {}",
    });
    await send("Page.navigate", { url: origin + "/" });

    const mouse = (type, x, y, extra = {}) =>
      send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: 0, ...extra });
    const s = {
      viewport,
      errors,
      choosers,
      send,
      evaluate,
      ax,
      waitFor,
      async settle() {
        await ax("settle()");
      },
      /** The center of the first visible element matching `selector` whose name matches `re`. */
      async locate(selector, re, what = re.source) {
        return waitFor(
          () => ax("center(" + JSON.stringify(selector) + ", " + reArgs(re) + ")"),
          10_000,
          what,
        );
      },
      async present(selector, re) {
        return ax("present(" + JSON.stringify(selector) + ", " + reArgs(re) + ")");
      },
      async click(selector, re, what) {
        const at = await s.locate(selector, re, what);
        if (at.disabled) fail((what ?? re.source) + " is disabled");
        await mouse("mouseMoved", at.x, at.y);
        await mouse("mousePressed", at.x, at.y, { buttons: 1, clickCount: 1 });
        await mouse("mouseReleased", at.x, at.y, { clickCount: 1 });
        await s.settle();
        return at;
      },
      async hover(selector, re, what) {
        const at = await s.locate(selector, re, what);
        await mouse("mouseMoved", at.x - 1, at.y - 1);
        await mouse("mouseMoved", at.x, at.y);
        return at;
      },
      async drag(from, to) {
        await mouse("mouseMoved", from.x, from.y);
        await mouse("mousePressed", from.x, from.y, { buttons: 1, clickCount: 1 });
        const steps = 6;
        for (let i = 1; i <= steps; i++)
          await mouse(
            "mouseMoved",
            from.x + ((to.x - from.x) * i) / steps,
            from.y + ((to.y - from.y) * i) / steps,
            { buttons: 1 },
          );
        await mouse("mouseReleased", to.x, to.y, { clickCount: 1 });
        await s.settle();
      },
      async press(combo) {
        const event = keyEvent(combo);
        await send("Input.dispatchKeyEvent", {
          type: event.text === undefined ? "rawKeyDown" : "keyDown",
          ...event,
        });
        await send("Input.dispatchKeyEvent", { type: "keyUp", ...event, text: undefined });
        await s.settle();
      },
      async close() {
        for (const fn of cleanup.toReversed()) await fn();
      },
    };
    await waitFor(() => ax("app()").then((a) => a === "idle"), 20_000, "Home");
    await s.settle();
    return s;
  } catch (error) {
    for (const fn of cleanup.toReversed()) await fn();
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Ways to reach states

const BUTTON = "button,[role=button],a[href],[role=menuitem],[role=radio],[role=tab]";

async function openSample(s, kind) {
  await s.click(BUTTON, kind === "image" ? /Crop · Draw · Frame/ : /Trim · Speed · Audio/);
  await s.waitFor(() => s.ax("ready()"), 30_000, kind + " editor");
  await sleep(300);
  await s.settle();
}

async function chooseFile(s, file) {
  await s.click(BUTTON, /^Choose file$/);
  const chooser = await s.waitFor(async () => s.choosers[0], 5_000, "file chooser");
  await s.send("DOM.setFileInputFiles", { files: [file], backendNodeId: chooser.backendNodeId });
  await sleep(300);
  await s.settle();
}

/**
 * A tool button. Phones name it "<one-word label>, <label>" when the word isn't in the label,
 * and video tools rename themselves "Close <label>" while open.
 */
const tool = (label, tray) => async (s) => {
  const re = new RegExp("^(?:\\w+, )?" + label + "$", "i");
  const open = new RegExp("^(?:\\w+, )?(?:Close )?" + label + "$", "i");
  await s.click("[aria-pressed]", re, label + " tool");
  await s.waitFor(() => s.present('[aria-pressed="true"]', open), 5_000, label + " tool pressed");
  if (tray) await s.waitFor(() => s.present(tray[0], tray[1]), 5_000, label + " options");
};

/** A tool's options row, named by its group label. */
const group = (re) => ["[role=toolbar],[role=group],[role=radiogroup]", re];
const COLOR = group(/^Color$/);

/** The document changed: Undo is enabled. */
async function edited(s, what) {
  await s.waitFor(
    () =>
      s
        .ax("center(" + JSON.stringify(BUTTON) + ", " + reArgs(/^Undo$/) + ")")
        .then((at) => at !== null && !at.disabled),
    5_000,
    what,
  );
}

/** The middle of the image on the stage. */
function stageCenter(s) {
  return s.locate('section[aria-label="Image"]', /.*/, "stage");
}

async function drawBox(s, label, tray) {
  await tool(label, tray)(s);
  const c = await stageCenter(s);
  const dx = Math.min(60, c.w / 5);
  const dy = Math.min(40, c.h / 5);
  await s.drag({ x: c.x - dx, y: c.y - dy }, { x: c.x + dx, y: c.y + dy });
  await edited(s, label + " shape");
}

const menu = (re) => async (s) => {
  await s.click(BUTTON, re);
  await s.waitFor(() => s.present("[role=menu]", /.*/), 5_000, "menu");
  await s.settle();
};

const tooltip = (re) => async (s) => {
  await s.hover(BUTTON + ",[aria-pressed]", re);
  await s.waitFor(() => s.present("[role=tooltip],.ui-tooltip", /./), 5_000, "tooltip");
  await sleep(200);
  await s.settle();
};

const copyToast = async (s) => {
  await s.press("Ctrl+c");
  await s.waitFor(() => s.present("[role=status]", /^Frame copied as PNG\.$/), 10_000, "toast");
  await s.settle();
};

async function split(s) {
  await s.click("[role=slider]", /^Timeline$/);
  await s.click(BUTTON + ",[aria-pressed]", /^Split at playhead$/);
  await edited(s, "split");
}

const SPEED = group(/^Playback speed$/);
const FADE_IN = group(/^Fade in$/);

/** A video tool on two clips, where its tray names the clip and adds the clip-or-all switch. */
const clips = (label) => async (s) => {
  await split(s);
  await tool(label, ["section", new RegExp("^" + label + " options$")])(s);
  await s.waitFor(() => s.present(group(/^Apply to$/)[0], /^Apply to$/), 5_000, "Apply to");
  await s.settle();
};

// ---------------------------------------------------------------------------
// The matrix

const STATES = [
  { id: "home", kind: "home", run: async () => {} },
  {
    id: "home-keybinds",
    kind: "home",
    run: async (s) => {
      await s.press("?");
      await s.waitFor(() => s.present("[role=dialog]", /.*/), 5_000, "shortcut sheet");
      await s.settle();
    },
  },
  {
    id: "home-star-prompt",
    kind: "home",
    starPrompt: true,
    run: async (s) => {
      await s.locate("a[href],button", /star/i, "star prompt");
      await sleep(300);
      await s.settle();
    },
  },
  { id: "home-tooltip", kind: "home", desktop: true, run: tooltip(/^View on GitHub$/) },
  {
    id: "home-recents",
    kind: "home",
    run: async (s) => {
      await openSample(s, "image");
      await s.click(BUTTON, /^Close file$/);
      await s.waitFor(() => s.ax("app()").then((a) => a === "idle"), 10_000, "Home");
      await s.locate("button,a", /^Open .*, edited /, "recent project");
      await s.settle();
    },
  },
  {
    id: "home-error",
    kind: "home",
    run: async (s) => {
      await chooseFile(s, frozenPath);
      await s.waitFor(
        () => s.present("[role=alert]", /is not a supported image or video\.$/),
        10_000,
        "error",
      );
      await s.settle();
    },
  },
  { id: "image", kind: "image", run: async () => {} },
  ...[
    ["select", "Select and move"],
    ["pen", "Pen", COLOR],
    ["highlighter", "Highlighter", COLOR],
    ["arrow", "Arrow", COLOR],
    ["rectangle", "Rectangle", COLOR],
    ["text", "Text", COLOR],
    ["redact", "Redact", group(/^Redaction style$/)],
    ["crop", "Crop", group(/^Aspect ratio$/)],
    ["frame", "Frame and background", group(/^Background$/)],
  ].map(([id, label, tray]) => ({ id: "image-tool-" + id, kind: "image", run: tool(label, tray) })),
  { id: "image-rectangle-drawn", kind: "image", run: (s) => drawBox(s, "Rectangle", COLOR) },
  {
    id: "image-redact-box",
    kind: "image",
    run: async (s) => {
      await drawBox(s, "Redact", group(/^Redaction style$/));
      await s.waitFor(
        () => s.present('[aria-pressed="true"]', /, selected$/),
        5_000,
        "selected box",
      );
    },
  },
  {
    id: "image-frame-custom",
    kind: "image",
    run: async (s) => {
      await tool("Frame and background", group(/^Background$/))(s);
      await s.click(BUTTON, /^Custom background$/);
      await s.waitFor(
        () => s.present("[role=dialog]", /Custom background/),
        5_000,
        "color popover",
      );
      await sleep(200);
      await s.settle();
    },
  },
  { id: "image-more-menu", kind: "image", run: menu(/^More$/) },
  { id: "image-export-menu", kind: "image", run: menu(/^Export format$/) },
  { id: "image-tooltip", kind: "image", desktop: true, run: tooltip(/^Pen$/) },
  {
    id: "image-toast",
    kind: "image",
    run: async (s) => {
      await s.press("Ctrl+e");
      await s.waitFor(() => s.present("[role=status]", /^Exported .+\.png$/), 10_000, "toast");
      await s.settle();
    },
  },
  { id: "video", kind: "video", run: async () => {} },
  ...[
    ["trim", "Trim", [BUTTON, /^Set in$/]],
    ["crop", "Crop and transform", group(/^Crop aspect ratio$/)],
    ["speed", "Speed", SPEED],
    ["audio", "Audio", FADE_IN],
  ].map(([id, label, tray]) => ({ id: "video-tool-" + id, kind: "video", run: tool(label, tray) })),
  { id: "video-more-menu", kind: "video", run: menu(/^More$/) },
  { id: "video-export-menu", kind: "video", run: menu(/^Export format$/) },
  { id: "video-tooltip", kind: "video", desktop: true, run: tooltip(/^Split at playhead$/) },
  { id: "video-toast", kind: "video", run: copyToast },
  { id: "video-clips-speed", kind: "video", run: clips("Speed") },
  { id: "video-clips-audio", kind: "video", run: clips("Audio") },
];

const HOLDOUT_STATES = [
  { id: "home", kind: "home", run: async () => {} },
  {
    id: "image-text-editing",
    kind: "image",
    run: async (s) => {
      await tool("Text", COLOR)(s);
      const c = await stageCenter(s);
      await s.drag(c, c);
      await s.waitFor(
        () => s.present("textarea,input[type=text],[contenteditable=true]", /.*/),
        5_000,
        "text field",
      );
      await s.settle();
    },
  },
  { id: "image-arrow-drawn", kind: "image", run: (s) => drawBox(s, "Arrow", COLOR) },
  {
    id: "image-tool-frame",
    kind: "image",
    run: tool("Frame and background", group(/^Background$/)),
  },
  {
    id: "video-split",
    kind: "video",
    run: async (s) => {
      await split(s);
      await s.settle();
    },
  },
  { id: "video-tool-speed", kind: "video", run: tool("Speed", SPEED) },
];

function matrix(states, viewports) {
  const out = [];
  for (const state of states)
    for (const viewport of viewports.filter((v) => !(state.desktop && v.phone)))
      for (const mode of MODES)
        out.push({ key: state.id + "@" + viewport.name + "-" + mode, state, viewport, mode });
  return out;
}

async function runState(env, cell) {
  const s = await openState(env, cell.state, cell.viewport, cell.mode);
  try {
    if (cell.state.kind === "image" || cell.state.kind === "video")
      await openSample(s, cell.state.kind);
    await cell.state.run(s);
    await s.settle();
    await s.evaluate(env.axeSource);
    const options = JSON.stringify({
      runOnly: { type: "tag", values: TAGS },
      resultTypes: ["violations"],
    });
    const result = await s.evaluate(
      "axe.run(document, " +
        options +
        ").then((r) => ({ version: axe.version, violations: r.violations.map((v) => ({ id: v.id, impact: v.impact, help: v.help, nodes: v.nodes.map((n) => ({ target: n.target, impact: n.impact, summary: n.failureSummary })) })) }))",
    );
    if (result.version !== frozen.axe) fail("axe " + result.version + " is not " + frozen.axe);
    let weight = 0;
    for (const v of result.violations)
      for (const n of v.nodes) weight += WEIGHT[n.impact ?? v.impact] ?? 1;
    if (env.shots) {
      await s.evaluate(
        "(() => { const st = document.createElement('style'); st.textContent = '*{caret-color:transparent!important}'; document.head.append(st); })()",
      );
      await s.settle();
      const { data } = await s.send("Page.captureScreenshot", { format: "png", fromSurface: true });
      writeFileSync(path.join(env.shots, cell.key + ".png"), Buffer.from(data, "base64"));
    }
    return { status: "ok", weight, violations: result.violations, errors: s.errors };
  } finally {
    await s.close();
  }
}

// ---------------------------------------------------------------------------

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : (process.argv[i + 1] ?? null);
};

async function main() {
  const holdout = process.argv.includes("--holdout");
  const cells = holdout ? matrix(HOLDOUT_STATES, HOLDOUT_VIEWPORTS) : matrix(STATES, VIEWPORTS);
  const keys = cells.map((c) => c.key);
  if (process.argv.includes("--list")) {
    process.stdout.write(JSON.stringify(keys, null, 2) + "\n");
    return 0;
  }
  if (JSON.stringify(keys) !== JSON.stringify(holdout ? frozen.holdout : frozen.states)) {
    console.warn("State list differs from the frozen list in axe-matrix.frozen.json");
    process.stdout.write("SCORE 999 (STATES)\n");
    return 2;
  }
  const scorer = createHash("sha256")
    .update(readFileSync(new URL(import.meta.url)))
    .update(readFileSync(path.join(here, "axe-parity.mjs")))
    .digest("hex");
  if (scorer !== frozen.scorerSha256) {
    console.warn("axe-matrix.mjs or axe-parity.mjs differs from the frozen scorer");
    process.stdout.write("SCORE 999 (SCORER)\n");
    return 2;
  }
  const only = arg("--only") === null ? null : new RegExp(arg("--only"));
  const out = arg("--out");
  const shots = out === null ? null : path.join(path.resolve(out), "shots");
  if (shots) {
    rmSync(shots, { recursive: true, force: true });
    mkdirSync(shots, { recursive: true });
  }
  const chromePath = findChrome();
  if (chromePath === null)
    throw new Error(
      "No pinned Chromium (Playwright chromium_headless_shell-" +
        frozen.playwrightBuild +
        "). Set CHROME_PATH.",
    );
  const axeDir = path.join(webRoot, "node_modules", "axe-core");
  const axeVersion = JSON.parse(readFileSync(path.join(axeDir, "package.json"), "utf8")).version;
  if (axeVersion !== frozen.axe)
    throw new Error("axe-core " + axeVersion + " is not " + frozen.axe);

  const scratch = mkdtempSync(path.join(tmpdir(), "axe-matrix-"));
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
      "--hide-scrollbars",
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
  if (!browserVersion.endsWith("/" + frozen.chrome))
    throw new Error(browserVersion + " is not the pinned " + frozen.chrome);
  const env = {
    browser,
    origin,
    shots,
    axeSource: readFileSync(path.join(axeDir, "axe.min.js"), "utf8"),
  };

  const selected = cells.filter((c) => only === null || only.test(c.key));
  const rows = Array.from({ length: selected.length });
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < selected.length) {
        const i = next++;
        const cell = selected[i];
        const started = Date.now();
        let row;
        try {
          row = await withTimeout(runState(env, cell), STATE_TIMEOUT_MS, cell.key);
        } catch (cause) {
          row = {
            status: "unreached",
            weight: UNREACHED,
            detail: cause instanceof Error ? cause.message.split("\n")[0] : String(cause),
          };
        }
        rows[i] = { key: cell.key, ...row, ms: Date.now() - started };
        const rules = (row.violations ?? []).map((v) => v.id + "x" + v.nodes.length).join(" ");
        console.warn(
          (row.status === "ok" ? String(row.weight).padStart(5) : "UNREACHED") +
            "  " +
            cell.key +
            "  " +
            (row.detail ?? rules),
        );
      }
    }),
  );

  const skipped = cells.length - selected.length;
  const unreached = rows.filter((r) => r.status !== "ok").length + skipped;
  const score = rows.reduce((sum, r) => sum + r.weight, 0) + skipped * UNREACHED;
  const byRule = new Map();
  for (const r of rows)
    for (const v of r.violations ?? []) {
      const w = v.nodes.reduce((sum, n) => sum + (WEIGHT[n.impact ?? v.impact] ?? 1), 0);
      byRule.set(v.id, (byRule.get(v.id) ?? 0) + w);
    }
  if (out)
    writeFileSync(
      path.join(path.resolve(out), "results.json"),
      JSON.stringify(
        { browser: browserVersion, axe: axeVersion, states: cells.length, unreached, score, rows },
        null,
        2,
      ),
    );
  console.warn(
    "\n" +
      browserVersion +
      ", axe " +
      axeVersion +
      ": " +
      cells.length +
      " states, " +
      unreached +
      " unreached",
  );
  for (const [rule, w] of [...byRule].toSorted((a, b) => b[1] - a[1]))
    console.warn("  " + String(w).padStart(5) + "  " + rule);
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
