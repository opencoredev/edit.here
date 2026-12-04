#!/usr/bin/env node
/**
 * Metadata-leak bench: runs every export path on fixtures that carry a canary in every metadata
 * slot, and counts the canaries that survive in what the user gets. Target: 0.
 *
 *   node apps/web/bench/metadata-leak.mjs [--json out.json]
 *
 * Paths: image export in the worker (over its own protocol) and on the page as PNG, JPEG and
 * WebP, image copy to the clipboard (the PNG written and the PNG read back), video trim (packet copy and re-encode), crop, cut plus speed, MP4 to WebM (and the
 * MP4-to-WebM audio fallback where this browser can't encode AAC), and the video Copy frame.
 * Each output is scanned byte by byte (raw and inflated, Latin-1 and UTF-16) and, for videos,
 * read back with ffprobe when it is installed.
 *
 * Exit codes: 0 when every case ran and nothing leaked; 1 when anything leaked; 2 when a case
 * failed, timed out or produced nothing, when the case list is incomplete, or when a fixture no
 * longer scores as leaky (a scorer that finds nothing must never pass).
 *
 * Chromium: CHROME_PATH, else Playwright's cached chrome-headless-shell or chromium.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "vite";
import { findLeaks, iccDescriptions, iccPayloads } from "./canaries.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const webRoot = path.resolve(here, "..");
const CASE_TIMEOUT_MS = 60_000;
const TOTAL_TIMEOUT_MS = 15 * 60_000;

const IMAGES = ["canary.png", "canary.jpg", "canary.webp"];
const VIDEOS = [
  "canary.mp4",
  "canary-iphone.mov",
  "canary-pce.mp4",
  "canary.webm",
  "canary-vorbis.webm",
];
const VIDEO_EDITS = ["trim-copy", "trim-reencode", "crop", "cut-speed", "webm", "webm-copy"];

/**
 * What each video case must report having done, so a case that quietly took another path fails
 * instead of passing. Trims from 1 s land on a keyframe and copy what the container and the
 * scrub allow: H.264 and AAC into MP4 (exercising the MP4 scrub of both), VP9 into WebM.
 * mediabunny re-encodes these Opus tracks on every trim (Opus pre-roll reaches back past the cut),
 * so Opus copy isn't required; Opus packets and their OpusHead carry no tags either way. AAC with a program config element and Vorbis must be re-encoded, and H.264 can't go into
 * WebM. VP9 trims and cuts into WebM smart-render: whole GOPs are copied and only the GOPs
 * that touch a cut are re-encoded. Everything else re-encodes the video. Chromium can't encode AAC, so audio that must be
 * encoded for MP4 falls back to WebM.
 */
const COPY_EXPECT = {
  "canary.mp4": {
    "trim-copy": /^video copy audio copy mp4,/,
    "webm-copy": /^video reencode audio reencode webm,/,
  },
  "canary-iphone.mov": {
    "trim-copy": /^video copy audio copy mp4,/,
    "webm-copy": /^video reencode audio reencode webm,/,
  },
  "canary-pce.mp4": {
    "trim-copy": /^video reencode audio reencode webm \(fell back from mp4\),/,
    "webm-copy": /^video reencode audio reencode webm,/,
  },
  "canary.webm": {
    "trim-copy": /^video copy audio \S+ webm/,
    "trim-reencode": /^video (copy|mixed \(\d+\/\d+ copied\)) audio \S+ webm/,
    webm: /^video (copy|mixed \(\d+\/\d+ copied\)) audio \S+ webm,/,
    "webm-copy": /^video copy audio \S+ webm,/,
  },
  "canary-vorbis.webm": {
    "trim-copy": /^video copy audio reencode webm/,
    "webm-copy": /^video copy audio reencode webm,/,
  },
};

function videoExpectation(name, edit) {
  const specific = COPY_EXPECT[name][edit];
  if (specific !== undefined) return specific;
  return edit === "webm" ? /^video reencode .* webm,/ : /^video reencode/;
}

const cases = [
  ...IMAGES.flatMap((name) => [
    ...["worker", "page"].flatMap((p) =>
      ["image/png", "image/jpeg", "image/webp"].map((format) => ({
        id: name + " " + p + " " + format.slice(6),
        kind: "image",
        call: "runImage",
        args: { name, path: p, format },
        expect: new RegExp("^" + p + " " + format),
      })),
    ),
    {
      id: name + " clipboard png",
      kind: "image",
      call: "runImage",
      args: { name, path: "clipboard", format: "image/png" },
      expect: /^clipboard read back/,
    },
  ]),
  ...VIDEOS.flatMap((name) => [
    ...VIDEO_EDITS.map((edit) => ({
      id: name + " " + edit,
      kind: "video",
      call: "runVideo",
      args: { name, edit },
      expect: videoExpectation(name, edit),
    })),
    {
      id: name + " copy-frame",
      kind: "image",
      call: "runFrame",
      args: { name },
      expect: /^clipboard read back/,
    },
  ]),
];
const EXPECTED_CASES = IMAGES.length * 7 + VIDEOS.length * (VIDEO_EDITS.length + 1);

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

function hasFfprobe() {
  try {
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** Every container and stream tag ffprobe reads, scanned for the canaries like the bytes are. */
function ffprobeLeaks(file) {
  const json = execFileSync(
    "ffprobe",
    ["-v", "error", "-show_format", "-show_streams", "-of", "json", file],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(json);
  const tags = [parsed.format?.tags ?? {}, ...(parsed.streams ?? []).map((s) => s.tags ?? {})];
  const text = tags.flatMap((t) => Object.entries(t).map(([k, v]) => k + "=" + v)).join("\n");
  return findLeaks(Buffer.from(text, "utf8")).map((leak) => "ffprobe:" + leak);
}

function cdp(url) {
  const socket = new WebSocket(url);
  let nextId = 1;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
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

async function main() {
  const jsonOut = process.argv.includes("--json")
    ? process.argv[process.argv.indexOf("--json") + 1]
    : null;
  const chromePath = findChrome();
  if (chromePath === null)
    throw new Error("No Chromium found. Set CHROME_PATH or run npx playwright install chromium.");
  const ffprobe = hasFfprobe();
  const scratch = mkdtempSync(path.join(tmpdir(), "metadata-leak-"));
  const cleanup = [() => rmSync(scratch, { recursive: true, force: true })];
  process.on("exit", () => cleanup.toReversed().forEach((fn) => fn()));

  // The fixtures must leak on their own, or the scorer is blind and a 0 means nothing.
  const blind = [...IMAGES, ...VIDEOS].filter(
    (name) => findLeaks(readFileSync(path.join(here, "fixtures", name))).length === 0,
  );
  if (blind.length > 0) throw new Error("Scorer finds no canary in fixtures: " + blind.join(", "));
  if (cases.length !== EXPECTED_CASES)
    throw new Error("Case list has " + cases.length + " cases, expected " + EXPECTED_CASES);

  const server = await createServer({
    root: webRoot,
    configFile: path.join(webRoot, "vite.config.ts"),
    logLevel: "error",
    server: { port: 0, host: "127.0.0.1" },
  });
  await server.listen();
  cleanup.push(() => void server.close());
  const origin = server.resolvedUrls.local[0].replace(/\/$/, "");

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
  await browser.send("Browser.grantPermissions", {
    origin,
    permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
  });
  const { targetId } = await browser.send("Target.createTarget", {
    url: origin + "/bench/harness.html",
  });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  const evaluate = async (expression) => {
    const result = await browser.send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (result.exceptionDetails)
      throw new Error(
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
      );
    return result.result.value;
  };
  await withTimeout(
    (async () => {
      while ((await evaluate("typeof window.bench")) !== "object")
        await new Promise((r) => setTimeout(r, 200));
    })(),
    60_000,
    "Harness load",
  );
  await browser.send("Page.bringToFront", {}, sessionId);

  // Profiles this browser writes into any canvas encode; anything else in an output is a leak.
  const allowedIcc = (await evaluate("window.bench.referenceProfiles()")).flatMap((reference) =>
    iccPayloads(Buffer.from(reference.base64, "base64")),
  );

  const rows = [];
  for (const c of cases) {
    const row = { id: c.id, status: "ok", detail: "", bytes: 0, leaks: [] };
    try {
      const result = await withTimeout(
        evaluate("window.bench." + c.call + "(" + JSON.stringify(c.args) + ")"),
        CASE_TIMEOUT_MS,
        c.id,
      );
      if (!c.expect.test(result.detail)) {
        throw new Error("took another path: " + result.detail + " (expected " + c.expect + ")");
      }
      const icc = [];
      for (const out of result.outputs) {
        const bytes = Buffer.from(out.base64, "base64");
        if (bytes.length === 0) throw new Error("empty output: " + out.label);
        const prefix = result.outputs.length > 1 ? out.label + ":" : "";
        row.bytes += bytes.length;
        icc.push(...iccDescriptions(bytes));
        row.leaks.push(...findLeaks(bytes, { allowedIcc }).map((leak) => prefix + leak));
        if (c.kind === "video" && ffprobe) {
          const file = path.join(scratch, "out-" + rows.length);
          writeFileSync(file, bytes);
          row.leaks.push(...ffprobeLeaks(file).map((leak) => prefix + leak));
        }
      }
      row.detail =
        result.detail +
        (icc.length > 0
          ? ", ICC " + [...new Set(icc)].map((d) => JSON.stringify(d)).join(" ")
          : "");
    } catch (cause) {
      row.status = "failed";
      row.detail = cause instanceof Error ? cause.message.split("\n")[0] : String(cause);
    }
    rows.push(row);
    console.warn(
      (row.status === "ok" ? (row.leaks.length === 0 ? "clean " : "LEAK  ") : "FAIL  ") +
        c.id +
        "  [" +
        row.detail +
        "]" +
        (row.leaks.length ? "  " + row.leaks.join(" ") : ""),
    );
  }
  // The MP4-to-WebM audio fallback only runs where the browser can't encode AAC (Chromium can't).
  if (!rows.some((r) => r.status === "ok" && r.detail.includes("fell back from mp4"))) {
    rows.push({
      id: "mp4-to-webm fallback",
      status: "failed",
      detail: "no case exercised it",
      bytes: 0,
      leaks: [],
    });
    console.warn("FAIL  mp4-to-webm fallback  [no case exercised it; this browser encodes AAC]");
  }

  const failed = rows.filter((r) => r.status !== "ok");
  const leaks = rows.reduce((n, r) => n + r.leaks.length, 0);
  const summary = {
    browser: browserVersion,
    ffprobe,
    cases: rows.length,
    failed: failed.length,
    leakingCases: rows.filter((r) => r.leaks.length > 0).length,
    leaks,
    rows,
  };
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(summary, null, 2));
  console.warn(
    "\n" +
      browserVersion +
      ", ffprobe " +
      (ffprobe ? "on" : "off") +
      ": " +
      rows.length +
      " cases, " +
      failed.length +
      " failed, " +
      summary.leakingCases +
      " leaking",
  );
  process.stdout.write(
    "LEAKS " +
      leaks +
      (failed.length > 0 ? " (INCOMPLETE: " + failed.length + " cases failed)" : "") +
      "\n",
  );
  return failed.length > 0 ? 2 : leaks > 0 ? 1 : 0;
}

withTimeout(main(), TOTAL_TIMEOUT_MS, "Bench").then(
  (code) => process.exit(code),
  (cause) => {
    console.error(cause instanceof Error ? cause.message : cause);
    process.exit(2);
  },
);
