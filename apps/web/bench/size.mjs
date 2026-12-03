#!/usr/bin/env node
/**
 * Size bench: exports a fixed corpus of screenshots, documents and photos through the image
 * editor's export path in headless Chromium and scores the total bytes written. Lower is better.
 *
 *   node apps/web/bench/size.mjs [--holdout] [--runs N] [--json out.json]
 *   node apps/web/bench/size.mjs --write-expected   (once, on main, to freeze size.expected.json)
 *
 * Gates, any of which fails the run (exit 2):
 *  - PNG cases must decode to exactly the pixels main's export decodes to (RGBA SHA-256 in
 *    size.expected.json), so a smaller PNG can't buy its bytes with a different picture.
 *  - JPEG and WebP cases must reach the case's SSIM floor against the lossless render of the same
 *    edit (which itself must match main's pixels): 0.995, or main's own SSIM where main is lower.
 *  - Every export of a case must write the same bytes, every fixture must match its frozen hash,
 *    and the case list must match the frozen one exactly. A missing or failed case fails.
 *
 * Prints "SIZE <bytes>" on stdout. --holdout scores the held-out fixtures instead.
 * Chromium: CHROME_PATH, else Playwright's cached chrome-headless-shell or chromium.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "vite";
import { decodePng, pixelHash, ssim } from "./size-pixels.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const webRoot = path.resolve(here, "..");
const EXPECTED_FILE = path.join(here, "size.expected.json");
const CASE_TIMEOUT_MS = 180_000;
const TOTAL_TIMEOUT_MS = 30 * 60_000;
const SSIM_TARGET = 0.995;

const PNG = "image/png";
const JPEG = "image/jpeg";
const WEBP = "image/webp";

const plain = {};
const framed = { frame: { enabled: true } };
const transparent = { transparent: true };
const redacted = {
  redactions: [
    {
      id: "r1",
      rect: { x: 0.08, y: 0.1, width: 0.5, height: 0.04 },
      style: "blackout",
      intensity: 0.5,
    },
    {
      id: "r2",
      rect: { x: 0.08, y: 0.3, width: 0.6, height: 0.12 },
      style: "pixelate",
      intensity: 0.6,
    },
    { id: "r3", rect: { x: 0.2, y: 0.6, width: 0.5, height: 0.15 }, style: "blur", intensity: 0.7 },
  ],
};
const croppedRedacted = {
  crop: { x: 0.05, y: 0.08, width: 0.7, height: 0.8 },
  redactions: [
    { id: "r1", rect: { x: 0.3, y: 0.2, width: 0.3, height: 0.08 }, style: "blur", intensity: 0.8 },
  ],
};

const MAIN = [
  ["ui-home.png", PNG, "plain", plain],
  ["ui-retina-code.png", PNG, "plain", plain],
  ["doc-light.png", PNG, "redacted", redacted],
  ["chat-ui.png", PNG, "framed", framed],
  ["logo-alpha.png", PNG, "transparent", transparent],
  ["photo-lake.jpg", PNG, "plain", plain],
  ["ui-home.png", PNG, "cropped-redacted", croppedRedacted],
  ["photo-lake.jpg", JPEG, "plain", plain],
  ["photo-cafe.jpg", JPEG, "framed", framed],
  ["ui-home.png", JPEG, "plain", plain],
  ["doc-light.png", JPEG, "redacted", redacted],
  ["photo-cafe.jpg", WEBP, "plain", plain],
  ["chat-ui.png", WEBP, "framed", framed],
  ["logo-alpha.png", WEBP, "transparent", transparent],
  ["ui-retina-code.png", WEBP, "plain", plain],
];
const HOLDOUT = [
  ["holdout/dashboard.png", PNG, "plain", plain],
  ["holdout/settings-form.png", PNG, "framed", framed],
  ["holdout/photo-street.jpg", PNG, "redacted", redacted],
  ["holdout/photo-street.jpg", JPEG, "plain", plain],
  ["holdout/settings-form.png", JPEG, "redacted", redacted],
  ["holdout/dashboard.png", WEBP, "framed", framed],
  ["holdout/photo-street.jpg", WEBP, "plain", plain],
];

const toCases = (list) =>
  list.map(([fixture, format, label, edit]) => ({
    id: fixture + " " + format.slice(6) + " " + label,
    fixture,
    format,
    edit,
  }));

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

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const hasAlpha = ({ rgba }) => {
  for (let i = 3; i < rgba.length; i += 4) if (rgba[i] !== 255) return true;
  return false;
};

/** SSIM over white and, where the reference has transparency, over black too; the lower one. */
function lookScore(reference, output) {
  const overWhite = ssim(reference, output);
  if (!hasAlpha(reference)) return overWhite;
  const invert = ({ width, height, rgba }) => {
    const out = Buffer.from(rgba);
    for (let i = 0; i < out.length; i += 4) {
      out[i] = 255 - out[i];
      out[i + 1] = 255 - out[i + 1];
      out[i + 2] = 255 - out[i + 2];
    }
    return { width, height, rgba: out };
  };
  return Math.min(overWhite, ssim(invert(reference), invert(output)));
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (name) => argv.includes(name);
  const option = (name) => (flag(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const writeExpected = flag("--write-expected");
  const holdout = flag("--holdout");
  const runs = Number(option("--runs") ?? 3);
  const jsonOut = option("--json");
  if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs takes a whole number above 0");

  const allCases = { main: toCases(MAIN), holdout: toCases(HOLDOUT) };
  const fixtures = [...new Set([...MAIN, ...HOLDOUT].map(([fixture]) => fixture))].toSorted();
  const fixtureHashes = Object.fromEntries(
    fixtures.map((f) => [f, sha256(readFileSync(path.join(here, "fixtures", "size", f)))]),
  );
  const expected = writeExpected ? null : JSON.parse(readFileSync(EXPECTED_FILE, "utf8"));
  if (expected !== null) {
    const changed = fixtures.filter((f) => expected.fixtures[f] !== fixtureHashes[f]);
    if (changed.length > 0 || Object.keys(expected.fixtures).length !== fixtures.length)
      throw new Error("Fixtures differ from the frozen set: " + (changed.join(", ") || "count"));
    for (const set of ["main", "holdout"]) {
      const ids = allCases[set].map((c) => c.id);
      const frozen = Object.keys(expected.cases[set]);
      if (ids.length !== frozen.length || ids.some((id, i) => id !== frozen[i]))
        throw new Error("The " + set + " case list differs from the frozen one");
    }
  }
  const cases = writeExpected
    ? [...allCases.main, ...allCases.holdout]
    : allCases[holdout ? "holdout" : "main"];

  const chromePath = findChrome();
  if (chromePath === null)
    throw new Error("No Chromium found. Set CHROME_PATH or run npx playwright install chromium.");
  const scratch = mkdtempSync(path.join(tmpdir(), "size-bench-"));
  const cleanup = [() => rmSync(scratch, { recursive: true, force: true })];
  process.on("exit", () => cleanup.toReversed().forEach((fn) => fn()));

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
  const { targetId } = await browser.send("Target.createTarget", {
    url: origin + "/bench/size-harness.html",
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
      while ((await evaluate("typeof window.sizeBench")) !== "object")
        await new Promise((r) => setTimeout(r, 200));
    })(),
    60_000,
    "Harness load",
  );
  await browser.send("Page.bringToFront", {}, sessionId);

  const exportCase = (spec, count) =>
    evaluate("window.sizeBench.run(" + JSON.stringify(spec) + ", " + count + ")");

  const rows = [];
  const frozen = { fixtures: fixtureHashes, cases: { main: {}, holdout: {} } };
  for (const c of cases) {
    const set = allCases.main.includes(c) ? "main" : "holdout";
    const row = { id: c.id, status: "ok", bytes: 0, ms: 0, detail: "" };
    try {
      await withTimeout(
        (async () => {
          const spec = { fixture: c.fixture, format: c.format, edit: c.edit };
          const result = await exportCase(spec, runs);
          if (!result.stable) throw new Error("exports of the same edit differ");
          if (result.type !== c.format) throw new Error("wrote " + result.type);
          const bytes = Buffer.from(result.base64, "base64");
          row.bytes = bytes.length;
          row.ms = Math.round(median(result.times));
          const lossless =
            c.format === PNG
              ? decodePng(bytes)
              : decodePng(
                  Buffer.from((await exportCase({ ...spec, format: PNG }, 1)).base64, "base64"),
                );
          const pixels = pixelHash(lossless);
          if (c.format === PNG) {
            if (writeExpected) frozen.cases[set][c.id] = { pixels, bytes: row.bytes };
            else if (pixels !== expected.cases[set][c.id].pixels)
              throw new Error("PNG pixels differ from main's export");
            row.detail = "pixels match";
            return;
          }
          if (!writeExpected && pixels !== expected.cases[set][c.id].reference)
            throw new Error("lossless reference differs from main's");
          const decoded = await evaluate(
            "window.sizeBench.decode(" + JSON.stringify(result.base64) + ")",
          );
          const look = lookScore(lossless, {
            width: decoded.width,
            height: decoded.height,
            rgba: Buffer.from(decoded.base64, "base64"),
          });
          if (writeExpected) {
            frozen.cases[set][c.id] = {
              reference: pixels,
              ssimFloor: Math.min(SSIM_TARGET, Math.floor(look * 1e4) / 1e4),
              ssimMain: look,
              bytes: row.bytes,
            };
          } else if (look < expected.cases[set][c.id].ssimFloor) {
            throw new Error(
              "SSIM " + look.toFixed(5) + " below " + expected.cases[set][c.id].ssimFloor,
            );
          }
          row.detail = "SSIM " + look.toFixed(5);
        })(),
        CASE_TIMEOUT_MS,
        c.id,
      );
    } catch (cause) {
      row.status = "failed";
      row.detail = cause instanceof Error ? cause.message.split("\n")[0] : String(cause);
    }
    rows.push(row);
    console.warn(
      (row.status === "ok" ? "ok    " : "FAIL  ") +
        c.id.padEnd(44) +
        String(row.bytes).padStart(10) +
        " B " +
        String(row.ms).padStart(6) +
        " ms  " +
        row.detail,
    );
  }

  const failed = rows.filter((r) => r.status !== "ok");
  const total = rows.reduce((n, r) => n + r.bytes, 0);
  if (writeExpected) {
    if (failed.length > 0) throw new Error(failed.length + " cases failed; nothing written");
    writeFileSync(
      EXPECTED_FILE,
      JSON.stringify({ browser: browserVersion, ...frozen }, null, 2) + "\n",
    );
    console.warn("Wrote " + path.relative(process.cwd(), EXPECTED_FILE));
  }
  const summary = {
    browser: browserVersion,
    set: holdout ? "holdout" : "main",
    runs,
    total,
    failed: failed.length,
    rows,
  };
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(summary, null, 2));
  console.warn("\n" + browserVersion + ": " + rows.length + " cases, " + failed.length + " failed");
  process.stdout.write(
    "SIZE " +
      total +
      (failed.length > 0 ? " (INCOMPLETE: " + failed.length + " cases failed)" : "") +
      "\n",
  );
  return failed.length > 0 ? 2 : 0;
}

withTimeout(main(), TOTAL_TIMEOUT_MS, "Bench").then(
  (code) => process.exit(code),
  (cause) => {
    console.error(cause instanceof Error ? cause.message : cause);
    process.exit(2);
  },
);
