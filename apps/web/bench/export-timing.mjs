#!/usr/bin/env node
/**
 * Export time gate: times this checkout's image exports against main's, paired and interleaved, in
 * headless Chromium through the size bench's harness (bench/size-harness.html).
 *
 *   MAIN_WEB=<main checkout>/apps/web node apps/web/bench/export-timing.mjs [--rounds N] [--runs N]
 *     [--only <regex>] [--json out.json]
 *
 * MAIN_WEB is the apps/web folder of a separate checkout of main with its dependencies installed:
 * another folder with different code, and no local changes under apps/web/src or packages. The gate
 * copies this checkout's frozen size harness into its bench folder (and stops if a different one is
 * already there) and serves both sides the same fixtures from
 * this checkout, so only the editor code differs between them. Each round
 * starts a fresh browser per checkout, alternating which goes first; a case's time is the median of
 * every export of it across rounds. Fails (exit 2) when a case passes its limit:
 *  - PNG: at most 2.5 times main's time and at most 400 ms over it.
 *  - JPEG and WebP: at most 1.5 times main's time.
 *
 * The cases cover the size corpus plus large images made from it with ffmpeg into
 * bench/fixtures/generated (4000x4000 and 7680x4320 screenshots, 2, 12 and 33 MP photos), where
 * the PNG encoder hands over to the browser's. They are not part of the size score.
 * Chromium: CHROME_PATH, else Playwright's cached chrome-headless-shell or chromium.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "vite";

const here = path.dirname(new URL(import.meta.url).pathname);
const webRoot = path.resolve(here, "..");
const sizeFixtures = path.join(here, "fixtures", "size");
const generated = path.join(here, "fixtures", "generated");
const SESSION_TIMEOUT_MS = 20 * 60_000;

const PNG = "image/png";
const JPEG = "image/jpeg";
const WEBP = "image/webp";
const LIMITS = {
  [PNG]: { ratio: 2.5, overMs: 400 },
  [JPEG]: { ratio: 1.5, overMs: Infinity },
  [WEBP]: { ratio: 1.5, overMs: Infinity },
};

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

/** Generated fixtures: name and the ffmpeg arguments (inputs from the size corpus) that make it. */
const GENERATED = [
  [
    "ui-4000.png",
    [
      "-i",
      "ui-retina-code.png",
      "-i",
      "doc-light.png",
      "-filter_complex",
      "[0]scale=4000:2500:flags=neighbor[a];[1]scale=4000:1500:flags=neighbor[b];[a][b]vstack",
    ],
  ],
  ["ui-8k.png", ["-i", "ui-retina-code.png", "-vf", "scale=7680:4320:flags=neighbor"]],
  ["photo-2m.png", ["-i", "photo-lake.jpg", "-vf", "scale=1920:1080:flags=lanczos"]],
  ["cafe-2m.png", ["-i", "photo-cafe.jpg", "-vf", "scale=1800:1200:flags=lanczos"]],
  ["photo-12m.png", ["-i", "photo-lake.jpg", "-vf", "scale=4000:3000:flags=lanczos"]],
  ["photo-8k.png", ["-i", "photo-lake.jpg", "-vf", "scale=7680:4320:flags=lanczos"]],
];

const CASES = [
  ["ui-home.png", PNG, "plain", plain],
  ["ui-retina-code.png", PNG, "plain", plain],
  ["doc-light.png", PNG, "redacted", redacted],
  ["chat-ui.png", PNG, "framed", framed],
  ["logo-alpha.png", PNG, "transparent", transparent],
  ["photo-lake.jpg", PNG, "plain", plain],
  ["holdout/photo-street.jpg", PNG, "plain", plain],
  ["../generated/photo-2m.png", PNG, "plain", plain],
  ["../generated/cafe-2m.png", PNG, "plain", plain],
  ["../generated/ui-4000.png", PNG, "plain", plain],
  ["../generated/ui-4000.png", PNG, "framed", framed],
  ["../generated/photo-12m.png", PNG, "plain", plain],
  ["../generated/photo-12m.png", PNG, "framed", framed],
  ["../generated/ui-8k.png", PNG, "plain", plain],
  ["../generated/photo-8k.png", PNG, "plain", plain],
  ["photo-lake.jpg", JPEG, "plain", plain],
  ["photo-cafe.jpg", JPEG, "framed", framed],
  ["ui-home.png", JPEG, "plain", plain],
  ["doc-light.png", JPEG, "redacted", redacted],
  ["../generated/photo-8k.png", JPEG, "plain", plain],
  ["photo-cafe.jpg", WEBP, "plain", plain],
  ["chat-ui.png", WEBP, "framed", framed],
  ["logo-alpha.png", WEBP, "transparent", transparent],
  ["ui-retina-code.png", WEBP, "plain", plain],
  ["../generated/ui-8k.png", WEBP, "plain", plain],
].map(([fixture, format, label, edit]) => ({
  id: fixture.replace("../generated/", "") + " " + format.slice(6) + " " + label,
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

const print = (line) => process.stdout.write(line + "\n");
const median = (values) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

/** Serves bench/fixtures/generated from this checkout, so main's server needs no copy of it. */
const fixtures = path.join(here, "fixtures");
const serveFixtures = {
  name: "export-timing-fixtures",
  configureServer(server) {
    server.middlewares.use("/bench/fixtures/", (req, res, next) => {
      const file = path.join(fixtures, path.normalize(decodeURIComponent(req.url.split("?")[0])));
      if (!file.startsWith(fixtures + path.sep) || !existsSync(file)) return next();
      res.setHeader("Content-Type", file.endsWith(".png") ? "image/png" : "image/jpeg");
      createReadStream(file).pipe(res);
    });
  },
};

/** One browser on `root`'s build of the editor; every case's export times and bytes. */
async function session(root, chromePath, cases, runs) {
  const server = await createServer({
    root,
    configFile: path.join(root, "vite.config.ts"),
    logLevel: "error",
    server: { port: 0, host: "127.0.0.1" },
    plugins: [serveFixtures],
  });
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, "");
  const profile = mkdtempSync(path.join(tmpdir(), "export-timing-"));
  const chrome = spawn(
    chromePath,
    [
      "--headless",
      "--no-sandbox",
      "--remote-debugging-port=0",
      "--user-data-dir=" + profile,
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  try {
    const wsUrl = await withTimeout(
      new Promise((resolve) => {
        let log = "";
        chrome.stderr.on("data", (chunk) => {
          log += chunk;
          const match = /DevTools listening on (ws:\/\/\S+)/.exec(log);
          if (match) resolve(match[1]);
        });
      }),
      30_000,
      "Chromium start",
    );
    const client = cdp(wsUrl);
    await client.opened;
    const { targetId } = await client.send("Target.createTarget", {
      url: origin + "/bench/size-harness.html",
    });
    const { sessionId } = await client.send("Target.attachToTarget", { targetId, flatten: true });
    const evaluate = async (expression) => {
      const result = await client.send(
        "Runtime.evaluate",
        { expression, awaitPromise: true, returnByValue: true },
        sessionId,
      );
      if (result.exceptionDetails) {
        throw new Error(
          result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
        );
      }
      return result.result.value;
    };
    while ((await evaluate("typeof window.sizeBench")) !== "object") {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    const results = {};
    for (const c of cases) {
      const spec = JSON.stringify({ fixture: c.fixture, format: c.format, edit: c.edit });
      results[c.id] = await evaluate(
        "window.sizeBench.run(" +
          spec +
          ", " +
          runs +
          ").then((r) => ({ times: r.times, bytes: Math.floor(r.base64.length * 3 / 4) }))",
      );
    }
    client.close();
    return results;
  } finally {
    chrome.kill("SIGKILL");
    await server.close();
    rmSync(profile, { recursive: true, force: true });
  }
}

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });

async function main() {
  const argv = process.argv.slice(2);
  const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const rounds = Number(option("--rounds") ?? 4);
  const runs = Number(option("--runs") ?? 3);
  const only = option("--only");
  const jsonOut = option("--json");
  const mainWeb = process.env.MAIN_WEB;
  if (!mainWeb || !existsSync(path.join(mainWeb, "vite.config.ts"))) {
    throw new Error("MAIN_WEB must name the apps/web folder of a checkout of main");
  }
  const mainHead = git(mainWeb, "rev-parse", "HEAD").trim();
  if (
    realpathSync(mainWeb) === realpathSync(webRoot) ||
    git(mainWeb, "rev-parse", "HEAD^{tree}") === git(webRoot, "rev-parse", "HEAD^{tree}")
  ) {
    throw new Error("MAIN_WEB must be a different checkout, with different code, from this one");
  }
  if (git(mainWeb, "status", "--porcelain", "--", "src", "../../packages").trim() !== "") {
    throw new Error("MAIN_WEB has local changes under apps/web/src or packages");
  }
  const chromePath = findChrome();
  if (chromePath === null) throw new Error("No Chromium found; set CHROME_PATH");
  for (const file of ["size-harness.html", "size-harness.ts"]) {
    const target = path.join(mainWeb, "bench", file);
    if (!existsSync(target)) {
      copyFileSync(path.join(here, file), target);
    } else if (!readFileSync(target).equals(readFileSync(path.join(here, file)))) {
      throw new Error(target + " differs from this checkout's frozen harness; remove it");
    }
  }
  print("main " + mainHead.slice(0, 12) + " at " + realpathSync(mainWeb));

  mkdirSync(generated, { recursive: true });
  for (const [name, args] of GENERATED) {
    if (existsSync(path.join(generated, name))) continue;
    execFileSync(
      "ffmpeg",
      ["-v", "error", "-y", ...args, "-frames:v", "1", path.join(generated, name)],
      {
        cwd: sizeFixtures,
      },
    );
  }

  const cases = only ? CASES.filter((c) => new RegExp(only).test(c.id)) : CASES;
  const roots = { main: path.resolve(mainWeb), branch: webRoot };
  const times = { main: {}, branch: {} };
  const bytes = { main: {}, branch: {} };
  for (let round = 0; round < rounds; round++) {
    for (const side of round % 2 === 0 ? ["main", "branch"] : ["branch", "main"]) {
      const results = await withTimeout(
        session(roots[side], chromePath, cases, runs),
        SESSION_TIMEOUT_MS,
        side + " round " + (round + 1),
      );
      for (const [id, result] of Object.entries(results)) {
        (times[side][id] ??= []).push(...result.times);
        bytes[side][id] = result.bytes;
      }
    }
  }

  const rows = cases.map((c) => {
    const mainMs = median(times.main[c.id]);
    const branchMs = median(times.branch[c.id]);
    const limit = LIMITS[c.format];
    const ratio = branchMs / mainMs;
    const ok = ratio <= limit.ratio && branchMs - mainMs <= limit.overMs;
    return {
      id: c.id,
      mainMs,
      branchMs,
      ratio,
      overMs: branchMs - mainMs,
      mainBytes: bytes.main[c.id],
      bytes: bytes.branch[c.id],
      ok,
    };
  });
  print(
    "case".padEnd(40) +
      "main ms".padStart(9) +
      "ms".padStart(7) +
      "ratio".padStart(8) +
      "over ms".padStart(9) +
      "main bytes".padStart(12) +
      "bytes".padStart(11),
  );
  for (const row of rows) {
    print(
      (row.ok ? "ok    " : "SLOW  ") +
        row.id.padEnd(34) +
        row.mainMs.toFixed(0).padStart(9) +
        row.branchMs.toFixed(0).padStart(7) +
        (row.ratio.toFixed(2) + "x").padStart(8) +
        row.overMs.toFixed(0).padStart(9) +
        String(row.mainBytes).padStart(12) +
        String(row.bytes).padStart(11),
    );
  }
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(rows, null, 2) + "\n");
  const slow = rows.filter((row) => !row.ok);
  print("\n" + rows.length + " cases, " + slow.length + " over the limit");
  process.exit(slow.length > 0 ? 2 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
