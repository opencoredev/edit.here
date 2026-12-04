#!/usr/bin/env node
/**
 * Format-matrix bench: every still a phone makes opens, previews and exports right.
 *
 *   node apps/web/bench/format-matrix.mjs [--set main|holdout] [--only <regex>] [--json out.json]
 *                                         [--dist <dir>]
 *
 * Builds the production bundle (or serves --dist), then drives headless Chromium through the real
 * UI for every case in bench/fixtures/formats{,-holdout}/manifest.json (written by
 * make-format-fixtures.mjs from synthetic patterns, never real photos):
 *
 *   open     the file goes in the way the case says: the Choose file chooser (Chromium picks the
 *            MIME type from the extension) or a drop carrying the case's own MIME type, often
 *            none, as files from Files on iOS, AirDrop and Android share sheets arrive.
 *   preview  the image editor shows it: the stage canvas has the displayed aspect (orientation
 *            applied) and looks like the reference fingerprint.
 *   export   Export PNG writes a PNG at the full displayed size that looks like the reference.
 *
 * A case passes only if all three hold; a case that is skipped, times out or throws fails.
 * Score: FAILING <n> (lower is better). The bench prints the worst score and exits 2 if the
 * fixtures or the case list differ from the frozen ones, or if a control case (a still every
 * browser opens today) fails, so a scorer that can't see a working app never passes.
 *
 * Chromium: CHROME_PATH, else Playwright's cached chrome-headless-shell or chromium. External
 * requests and the service worker are blocked; nothing leaves the machine. Needs ffmpeg.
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
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { resolveServedPath, servedFileInside } from "./serve-path.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const webRoot = path.resolve(here, "..");

const OPEN_MS = 60_000;
const EXPORT_MS = 90_000;
const CASE_TIMEOUT_MS = 180_000;
const TOTAL_TIMEOUT_MS = 40 * 60_000;
const CONCURRENCY = 3;
/** Mean absolute error per channel (0-255) a 32x32 fingerprint may differ by. */
const TOLERANCE = 12;
/** The stage draws a resampled preview; allow a little more there. */
const PREVIEW_SLACK = 6;

// ---------------------------------------------------------------------------
// Frozen corpus

/** sha256 over every fixture file (name and bytes, sorted) and the case count, per set. */
const FROZEN = {
  main: {
    dir: "formats",
    cases: 24,
    sha256: "20498cf950281db4b88ff3496f72ce9d385436d5265b035e1581eeb4e0e99b20",
  },
  holdout: {
    dir: "formats-holdout",
    cases: 9,
    sha256: "b58251ad29121982b286709971120f8fa5bdf8277cf00c08c235682a8ebf1ee7",
  },
};

function corpusHash(dir) {
  const hash = createHash("sha256");
  for (const name of readdirSync(dir).toSorted()) {
    hash.update(name + "\0");
    hash.update(readFileSync(path.join(dir, name)));
  }
  return hash.digest("hex");
}

// ---------------------------------------------------------------------------
// Page helpers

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
    stage: () => [...document.querySelectorAll("canvas[role=img]")].find(visible) ?? null,
    ready: () => {
      const button = exportButton();
      if (!button || button.disabled) return false;
      return window.__bench.loading().length === 0 && window.__bench.stage() !== null;
    },
    messages: () =>
      [...document.querySelectorAll('[role=alert], [role=alertdialog], [role=dialog]')]
        .filter(visible)
        .map((el) => (el.innerText || el.textContent || "").trim().replace(/\s+/g, " "))
        .filter((text) => text.length > 0),
    /** The stage canvas as a 32x32 RGB box average over black, plus its pixel size. */
    stagePrint: () => {
      const stage = window.__bench.stage();
      if (stage === null || stage.width === 0 || stage.height === 0) return null;
      const w = stage.width;
      const h = stage.height;
      const copy = document.createElement("canvas");
      copy.width = w;
      copy.height = h;
      const ctx = copy.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(stage, 0, 0);
      const data = ctx.getImageData(0, 0, w, h).data;
      const sums = new Float64Array(32 * 32 * 3);
      const counts = new Float64Array(32 * 32);
      for (let y = 0; y < h; y++) {
        const cy = Math.min(31, Math.floor((y * 32) / h));
        for (let x = 0; x < w; x++) {
          const cx = Math.min(31, Math.floor((x * 32) / w));
          const i = (y * w + x) * 4;
          const a = data[i + 3] / 255;
          const cell = cy * 32 + cx;
          sums[cell * 3] += data[i] * a;
          sums[cell * 3 + 1] += data[i + 1] * a;
          sums[cell * 3 + 2] += data[i + 2] * a;
          counts[cell]++;
        }
      }
      const print = [];
      for (let cell = 0; cell < 1024; cell++)
        for (let k = 0; k < 3; k++) print.push(Math.round(sums[cell * 3 + k] / Math.max(1, counts[cell])));
      return { width: w, height: h, print };
    },
  };
})();
`;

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
    await sleep(150);
  }
};

const byText = (selector, pattern) =>
  "[...document.querySelectorAll(" +
  JSON.stringify(selector) +
  ")].find((el) => window.__bench.visible(el) && " +
  pattern.toString() +
  ".test(window.__bench.label(el)))";

// ---------------------------------------------------------------------------
// Pixels

function meanError(a, b) {
  let total = 0;
  for (let i = 0; i < 3072; i++) total += Math.abs(a[i] - b[i]);
  return total / 3072;
}

/** Size and 32x32 RGB fingerprint (alpha composited over black) of an exported PNG. */
function exportPrint(file) {
  const [width, height] = execFileSync(
    "ffprobe",
    [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height",
      "-of",
      "csv=p=0",
      file,
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split(",")
    .map(Number);
  const raw = execFileSync(
    "ffmpeg",
    [
      "-v",
      "error",
      "-i",
      file,
      "-vf",
      "format=rgba,premultiply=inplace=1,scale=32:32:flags=area,format=rgb24",
      "-frames:v",
      "1",
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "-",
    ],
    { maxBuffer: 1 << 20 },
  );
  return { width, height, print: [...raw] };
}

// ---------------------------------------------------------------------------
// One case

async function runCase(env, c) {
  const { browser, origin, scratch, fixtureDir } = env;
  const cleanup = [];
  const state = { sessions: new Set(), downloads: [], choosers: 0, exceptions: [] };
  const { browserContextId } = await browser.send("Target.createBrowserContext", {
    disposeOnDetach: true,
  });
  cleanup.push(() =>
    browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {}),
  );
  const downloadDir = path.join(scratch, "downloads", c.id);
  mkdirSync(downloadDir, { recursive: true });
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
  state.sessions.add(sessionId);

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
      if (method === "Runtime.exceptionThrown")
        state.exceptions.push(
          params.exceptionDetails?.exception?.description?.split("\n")[0] ??
            params.exceptionDetails?.text,
        );
      if (method === "Target.attachedToTarget") {
        const child = params.sessionId;
        state.sessions.add(child);
        await browser
          .send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, child)
          .catch(() => {});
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
    for (const type of ["mousePressed", "mouseReleased"])
      await send("Input.dispatchMouseEvent", {
        type,
        x: point.x,
        y: point.y,
        button: "left",
        clickCount: 1,
      });
  };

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
    await send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });
    await send("Page.navigate", { url: origin + "/" });
    if (!(await waitFor(() => bench("home()").catch(() => false), 20_000)))
      throw new Error("setup: Home never loaded");

    // Open
    const file = path.join(fixtureDir, c.file);
    if (c.open.via === "chooser") {
      await click("document.querySelector('button[aria-label=\"Choose file\"]')", "Choose file");
      if (!(await waitFor(async () => state.choosers > 0, 5_000)))
        throw new Error("setup: no file chooser opened");
      await send("DOM.setFileInputFiles", {
        files: [file],
        backendNodeId: state.lastChooser.backendNodeId,
      });
    } else {
      const bytes = readFileSync(file).toString("base64");
      await evaluate(
        "(() => { const bin = atob(" +
          JSON.stringify(bytes) +
          "); const buf = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);" +
          " const dt = new DataTransfer(); dt.items.add(new File([buf], " +
          JSON.stringify(c.file) +
          ", { type: " +
          JSON.stringify(c.open.type) +
          " }));" +
          " for (const type of ['dragenter', 'dragover', 'drop']) document.body.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt })); })()",
      );
    }
    const opened = await waitFor(async () => {
      if (await bench("ready()")) return "ready";
      const messages = await bench("messages()");
      return messages.length > 0 ? "message: " + messages.join(" | ").slice(0, 160) : null;
    }, OPEN_MS);
    if (opened === null)
      return { status: "fail", detail: "open: never ready in " + OPEN_MS / 1000 + " s" };
    if (opened !== "ready") return { status: "fail", detail: "open: " + opened };

    // Preview
    const expected = [...Buffer.from(c.fingerprint, "base64")];
    const tolerance = c.tolerance ?? TOLERANCE;
    let preview = null;
    let previewError = Infinity;
    await waitFor(async () => {
      preview = await bench("stagePrint()");
      if (preview === null) return false;
      previewError = meanError(preview.print, expected);
      return previewError < tolerance + PREVIEW_SLACK;
    }, 5_000);
    if (preview === null) return { status: "fail", detail: "preview: no stage canvas" };
    const wantAspect = c.width / c.height;
    const aspectOff = Math.abs(preview.width / preview.height - wantAspect) / wantAspect;
    if (aspectOff > 0.02)
      return {
        status: "fail",
        detail:
          "preview: stage " +
          preview.width +
          "x" +
          preview.height +
          ", want aspect of " +
          c.width +
          "x" +
          c.height,
      };
    if (previewError >= tolerance + PREVIEW_SLACK)
      return {
        status: "fail",
        detail: "preview: looks wrong (error " + previewError.toFixed(1) + ")",
      };

    // Export PNG
    await click(
      "document.querySelector('button[aria-label=\"Export format\"]')",
      "Export format menu",
    );
    await sleep(300);
    await click(byText("[role=menuitem], [role=menuitemradio]", /^Export .*PNG/i), "Export PNG");
    const download = await waitFor(async () => {
      const messages = await bench("messages()").catch(() => []);
      const failed = messages.find((m) => /couldn|can['’]?t|failed|error|not /i.test(m));
      if (failed) return { failed };
      return state.downloads.find((d) => d.done) ?? null;
    }, EXPORT_MS);
    if (download === null)
      return { status: "fail", detail: "export: no download in " + EXPORT_MS / 1000 + " s" };
    if (download.failed)
      return { status: "fail", detail: "export: " + download.failed.slice(0, 160) };
    const out = path.join(downloadDir, download.guid);
    const bytes = readFileSync(out);
    if (!bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])))
      return { status: "fail", detail: "export: " + download.name + " is not a PNG" };
    const exported = exportPrint(out);
    if (exported.width !== c.width || exported.height !== c.height)
      return {
        status: "fail",
        detail:
          "export: " +
          exported.width +
          "x" +
          exported.height +
          ", want " +
          c.width +
          "x" +
          c.height,
      };
    const exportError = meanError(exported.print, expected);
    if (exportError >= tolerance)
      return {
        status: "fail",
        detail: "export: looks wrong (error " + exportError.toFixed(1) + ")",
      };
    return {
      status: "pass",
      detail: "preview " + previewError.toFixed(1) + ", export " + exportError.toFixed(1),
    };
  } finally {
    for (const fn of cleanup.toReversed()) await fn();
  }
}

// ---------------------------------------------------------------------------

const arg = (name) =>
  process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null;

async function main() {
  const setName = arg("--set") ?? "main";
  const frozen = FROZEN[setName];
  if (frozen === undefined) throw new Error("--set must be main or holdout");
  const only = arg("--only") === null ? null : new RegExp(arg("--only"));
  const jsonOut = arg("--json");
  const chromePath = findChrome();
  if (chromePath === null)
    throw new Error("No Chromium found. Set CHROME_PATH or run npx playwright install chromium.");

  const fixtureDir = path.join(here, "fixtures", frozen.dir);
  const manifest = JSON.parse(readFileSync(path.join(fixtureDir, "manifest.json"), "utf8"));
  const cases = manifest.cases;
  const hash = corpusHash(fixtureDir);
  const broken = [];
  if (process.argv.includes("--print-hash")) {
    process.stdout.write(hash + "\n");
    return 0;
  }
  if (hash !== frozen.sha256) broken.push("fixtures changed (sha256 " + hash + ")");
  if (cases.length !== frozen.cases || new Set(cases.map((c) => c.id)).size !== frozen.cases)
    broken.push("case list has " + cases.length + " cases, expected " + frozen.cases);
  const selected = cases.filter((c) => only === null || only.test(c.id));
  if (broken.length > 0) {
    console.warn("Frozen corpus broken: " + broken.join("; "));
    process.stdout.write("FAILING " + cases.length + " (CORPUS)\n");
    return 2;
  }

  const scratch = mkdtempSync(path.join(tmpdir(), "format-matrix-"));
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
  const env = { browser, origin, scratch, fixtureDir };

  const rows = Array.from({ length: selected.length });
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < selected.length) {
        const i = next++;
        const c = selected[i];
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
        rows[i] = { id: c.id, file: c.file, ...row, ms: Date.now() - started };
        console.warn(
          (row.status === "pass" ? "pass  " : "FAIL  ") + c.id + "  [" + row.detail + "]",
        );
      }
    }),
  );
  const ran = rows.filter((r) => r !== undefined);
  const failing = ran.filter((r) => r.status !== "pass").length + (selected.length - ran.length);
  const blind = ran.filter((r) => r.status !== "pass" && cases.find((c) => c.id === r.id)?.control);
  const summary = { browser: browserVersion, set: setName, cases: selected.length, failing, rows };
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(summary, null, 2));
  if (blind.length > 0) {
    console.warn(
      "\nControl cases failed; the bench can't see a working app: " +
        blind.map((r) => r.id).join(", "),
    );
    process.stdout.write("FAILING " + selected.length + " (BLIND)\n");
    return 2;
  }
  console.warn(
    "\n" +
      browserVersion +
      ": " +
      setName +
      ", " +
      selected.length +
      " cases, " +
      failing +
      " failing",
  );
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
