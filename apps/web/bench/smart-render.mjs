#!/usr/bin/env node
/**
 * Smart-render bench: an export that only trims, splits, cuts or changes the speed of some clips
 * keeps the source's own packets everywhere the frames are left alone, and those frames decode
 * bit for bit as they do in the source.
 *
 *   node apps/web/bench/smart-render.mjs [--only <regex>] [--json out.json] [--fixtures a,b]
 *       [--set holdout]
 *
 * --fixtures replaces the WebM fixtures with other files under bench/fixtures (paths relative to
 * it), exported to the container of their extension. --set holdout runs the VP9 holdout instead
 * (fixtures/smart-holdout, built by make-smart-fixtures.mjs and never tuned on) with edits drawn
 * from a fixed seed rather than the ones below.
 *
 * Each case exports clips of a fixture (source frame ranges, each at a speed) through the real
 * export path in headless Chromium, then checks the file with ffmpeg:
 *   - every frame decodes without an error, in the order the clips ask for, and no other frame;
 *   - each frame shows at its exact output time (the clip's start on the output timeline plus its
 *     offset in the clip, divided by the clip's speed) and the video lasts exactly the clips;
 *   - every frame whose packet is byte for byte a source packet decodes bit-identical to the source
 *     frame it should show (the checksum of the decoded planes from ffmpeg's showinfo filter, which
 *     hashes the frame as decoded; framemd5 converts first when the output's colour tags differ
 *     from the source's), so a copied packet never decodes differently;
 *   - every frame, copied or encoded, looks like the source frame it should show more than like
 *     the source frames around it (grey 48x48 thumbnails), so an encoded section can't show a
 *     neighbouring, repeated or swapped picture;
 *   - with the default fixtures, every case copies at least one packet, so a change that quietly
 *     re-encodes everything fails; with the holdout, every case copies exactly the packets its
 *     GOPs allow. Files given with --fixtures may copy nothing (some are meant to fall back);
 *   - a source whose packets share a timestamp is never spliced: a time can't name one of its
 *     packets, so smart render must decline it. Only a trim (one clip at speed 1) may copy from
 *     it, and only every packet (the whole-packet trim copy, as on main). Such a source is checked
 *     against its packets in file order, its tied frames must still show their own pictures, and
 *     FFmpeg's complaint that a dts doesn't increase is not counted as a decode error only when it
 *     names a time two of the output's own packets share.
 *
 * A packet time or the last packet's duration that ffprobe can't read (N/A) fails the case. A
 * WebM output whose last frame lasts under 1 ms is measured by its container's Duration: WebM
 * writes that frame as 0 ms, which FFmpeg reads as the track's default frame duration.
 *
 * Output: "SMART_E2E copied <c>/<n> frames, failing <f>" on stdout, then "SCORE <f>" (failing
 * cases). Exit 0 when every case passes, 2 otherwise. SMART_KEEP=<dir> keeps the exported files.
 *
 * Chromium: CHROME_PATH, else Playwright's cached chrome-headless-shell or chromium. Needs ffmpeg
 * and ffprobe on PATH.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "vite";

const here = path.dirname(new URL(import.meta.url).pathname);
const webRoot = path.resolve(here, "..");
const CASE_TIMEOUT_MS = 120_000;

/** Source frames [first, end) and speed per clip, as fractions of the fixture's frame count. */
const EDITS = {
  "trim-mid": [[0.05, 0.79, 1]],
  "trim-key": [[1 / 6, 0.93, 1]],
  whole: [[0, 1, 1]],
  cut: [
    [0, 0.27, 1],
    [0.42, 1, 1],
  ],
  "cut-three": [
    [0.02, 0.2, 1],
    [0.35, 0.53, 1],
    [0.67, 0.99, 1],
  ],
  split: [
    [0.1, 0.4, 1],
    [0.4, 0.9, 1],
  ],
  "split-speed": [
    [0.07, 0.4, 1],
    [0.4, 0.73, 2],
  ],
};

/**
 * `copies`: "some" needs every case to copy a packet; "floor" exactly the packets the GOPs allow
 * (copyFloor); "none" no splice (a trim may still copy every packet); null any.
 * smart/vp9-short-last.mp4 (VP9 in MP4) has a last frame of 0.4 ms, so a cut at its start and the
 * end of the track are under the export's half-millisecond tolerance apart; it exports to WebM.
 */
const FIXTURES = [
  { name: "frames/vp9-25.webm", format: "webm", copies: "some" },
  { name: "canary.webm", format: "webm", copies: "some" },
  { name: "canary-vorbis.webm", format: "webm", copies: "some" },
  { name: "smart/vp9-shared-key-time.webm", format: "webm", copies: "none" },
  { name: "smart/vp9-short-last.mp4", format: "webm", copies: "some" },
];

const HOLDOUT_DIR = "smart-holdout";

/** Same generator as the planner scorer, so holdout edits depend only on the seed. */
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

/** Seeded holdout edits over `count` frames, as [first, end, speed] frame clips. */
function holdoutEdits(name, count) {
  let seed = 7919;
  for (const char of name) seed = (Math.imul(seed, 31) + char.charCodeAt(0)) >>> 0;
  const random = rng(seed);
  const pick = (lo, hi) => lo + Math.floor(random() * Math.max(1, hi - lo));
  const a = pick(1, Math.floor(count / 3));
  const b = pick(Math.floor((2 * count) / 3), count - 1);
  const m = pick(a + 2, b - 1);
  const c = pick(m + 1, b - 1);
  const t1 = pick(0, Math.floor(count / 5));
  const t2 = pick(t1 + 3, Math.floor((2 * count) / 5));
  const t3 = pick(t2 + 2, Math.floor((3 * count) / 5));
  const t4 = pick(t3 + 3, Math.floor((4 * count) / 5));
  const t5 = pick(t4 + 2, count - 1);
  const short = pick(1, count - 4);
  return {
    trim: [[a, b, 1]],
    "trim-start": [[0, m, 1]],
    "trim-end": [[m, count, 1]],
    "trim-short": [[short, short + 3, 1]],
    cut: [
      [a, m, 1],
      [c, b, 1],
    ],
    "cut-three": [
      [t1, t2, 1],
      [t3, t4, 1],
      [t5, count, 1],
    ],
    split: [
      [a, m, 1],
      [m, b, 1],
    ],
    "speed-split": [
      [a, m, 2],
      [m, b, 1],
    ],
  };
}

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

/**
 * Checksum of every decoded frame of the first video stream in presentation order, read by
 * showinfo straight off the decoder (an encoder's output format would convert frames whose
 * colour tags differ, and hash what it converted instead). Another thread's log line, such as an
 * Opus parse error, can land inside a frame's line, so each frame takes the first checksum after
 * its number.
 */
function frameHashes(file) {
  const result = spawnSync(
    "ffmpeg",
    ["-i", file, "-map", "0:v:0", "-fps_mode", "passthrough", "-vf", "showinfo", "-f", "null", "-"],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return [
    ...(result.stderr ?? "").matchAll(/Parsed_showinfo[^\n]* n: *\d+ [\s\S]*?checksum:([0-9A-F]+)/g),
  ].map((match) => match[1]);
}

/**
 * Errors ffmpeg reports decoding every video packet of the file. Probing still reads a few audio
 * packets, and lines from the audio decoders are left out: this bench checks the picture.
 */
function decodeErrors(file, { tiedTimes }) {
  const result = spawnSync(
    "ffmpeg",
    [
      "-v", "error", "-i", file, "-map", "0:v:0", "-fps_mode", "passthrough",
      "-enc_time_base", "1:1000", "-f", "null", "-",
    ],
    { encoding: "utf8" },
  );
  return (result.stderr ?? "")
    .split("\n")
    .filter((line) => line !== "" && !/^\[(opus|vorbis|aac) @/.test(line))
    .filter((line) => !isTieComplaint(line, tiedTimes))
    .join("\n");
}

/**
 * Whether a line is FFmpeg's complaint that a dts doesn't increase ("... dts to muxer in stream 0:
 * 760 >= 760", in the 1 ms time base decodeErrors encodes in) for a time that two of the output's
 * own packets share. A whole-packet copy of a source with tied times keeps the tie, and only that
 * complaint is expected from it.
 */
function isTieComplaint(line, tiedTimes) {
  const match = /non monotonically increasing dts to muxer in stream 0: (\d+) >= (\d+)$/.exec(line);
  return match !== null && match[1] === match[2] && tiedTimes.has(Number(match[1]));
}

/** The length the container records (WebM's segment Duration), in seconds. */
function containerDuration(file) {
  const args = ["-v", "error", "-show_entries", "format=duration", "-of", "json", file];
  return Number(JSON.parse(execFileSync("ffprobe", args, { encoding: "utf8" })).format.duration);
}

const THUMB_SIDE = 48;
const NEIGHBOURS = 8;

/** Grey 48x48 thumbnail of every decoded frame of the first video stream, in presentation order. */
function thumbnails(file) {
  const raw = execFileSync(
    "ffmpeg",
    [
      "-v", "error", "-i", file, "-map", "0:v:0", "-fps_mode", "passthrough",
      "-vf", "scale=" + THUMB_SIDE + ":" + THUMB_SIDE + ":flags=area,format=gray",
      "-f", "rawvideo", "-",
    ],
    { maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
  );
  const size = THUMB_SIDE * THUMB_SIDE;
  return Array.from({ length: Math.floor(raw.length / size) }, (_, index) =>
    raw.subarray(index * size, (index + 1) * size),
  );
}

function meanSquaredError(a, b) {
  let sum = 0;
  for (let index = 0; index < a.length; index++) sum += (a[index] - b[index]) ** 2;
  return sum / a.length;
}

/**
 * Whether a decoded thumbnail is clearly closer to a source frame near the one asked for: closer
 * by more than half the distance between the two source frames, so encoding noise between
 * near-identical frames doesn't count.
 */
function showsAnotherFrame(picture, sourcePictures, frame) {
  const asked = sourcePictures[frame];
  const off = meanSquaredError(picture, asked);
  const last = Math.min(sourcePictures.length - 1, frame + NEIGHBOURS);
  for (let other = Math.max(0, frame - NEIGHBOURS); other <= last; other++) {
    if (other === frame) continue;
    const near = sourcePictures[other];
    if (off - meanSquaredError(picture, near) > meanSquaredError(asked, near) / 2) return true;
  }
  return false;
}

/** Start, duration, key flag and SHA-256 of every video packet, in presentation order. */
function packetTimes(file) {
  const { packets } = JSON.parse(
    execFileSync(
      "ffprobe",
      [
        "-v", "error", "-select_streams", "v:0", "-show_data_hash", "sha256",
        "-show_entries", "packet=pts_time,duration_time,flags,data_hash", "-of", "json", file,
      ],
      { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
    ),
  );
  return packets
    .map((packet) => ({
      time: Number(packet.pts_time),
      duration: Number(packet.duration_time),
      key: packet.flags.startsWith("K"),
      hash: packet.data_hash,
    }))
    .toSorted((a, b) => a.time - b.time);
}

/**
 * Packets a smart render copies at best from a VP8/VP9 source (decode order is presentation
 * order): in each run of speed-1 clips that meet in the source, every frame from its first
 * keyframe on.
 */
function copyFloor(sourcePackets, clips) {
  const runs = [];
  for (const [first, end, speed] of clips) {
    const last = runs.at(-1);
    if (speed !== 1) runs.push(null);
    else if (last !== undefined && last !== null && last.end === first) last.end = end;
    else runs.push({ first, end });
  }
  let floor = 0;
  for (const run of runs) {
    if (run === null) continue;
    const key = sourcePackets.findIndex(
      (p, frame) => p.key && frame >= run.first && frame < run.end,
    );
    if (key >= 0) floor += run.end - key;
  }
  return floor;
}

/** Checks one export against its clips; returns the problems found. */
function check({ source, out, format, clips, ranges, copied, packets, copies }) {
  const problems = [];
  const times = packetTimes(out);
  // Only a source with tied times (copies "none") may keep them, and only where the output does.
  const tiedTimes = new Set(
    copies === "none"
      ? times
          .filter((packet, index) => index > 0 && packet.time === times[index - 1].time)
          .map((packet) => Math.round(packet.time * 1000))
      : [],
  );
  const errors = decodeErrors(out, { tiedTimes });
  if (errors !== "") problems.push("decode: " + errors.split("\n")[0]);
  const sourceFrames = frameHashes(source);
  const sourcePackets = packetTimes(source);
  const sourceTimes = sourcePackets.map((p) => p.time);
  const sourceHashes = new Set(sourcePackets.map((p) => p.hash));
  const expected = [];
  let offset = 0;
  for (const [index, [first, last]] of clips.entries()) {
    const { start, end, speed } = ranges[index];
    for (let frame = first; frame < last; frame++)
      expected.push({ frame, time: offset + (sourceTimes[frame] - start) / speed });
    offset += (end - start) / speed;
  }
  const frames = frameHashes(out);
  if (frames.length !== expected.length || times.length !== expected.length)
    problems.push(
      "frames: " + frames.length + " decoded, " + times.length + " packets, expected " + expected.length,
    );
  let identical = 0;
  let copiedChanged = 0;
  let late = 0;
  for (const [index, want] of expected.entries()) {
    const same = frames[index] === sourceFrames[want.frame];
    if (same) identical++;
    const got = times[index];
    if (got !== undefined && sourceHashes.has(got.hash) && !same) copiedChanged++;
    if (got === undefined || !(Math.abs(got.time - times[0].time - want.time) <= 0.0015)) late++;
  }
  if (late > 0) problems.push(late + " frames off their output time");
  const sourcePictures = thumbnails(source);
  const pictures = thumbnails(out);
  const wrong = expected.filter(
    (want, index) =>
      pictures[index] !== undefined &&
      sourcePictures[want.frame] !== undefined &&
      showsAnotherFrame(pictures[index], sourcePictures, want.frame),
  ).length;
  if (wrong > 0) problems.push(wrong + " frames show another source frame");
  if (copies === "some" && copied === 0) problems.push("copied no packets");
  if (copies === "floor") {
    const floor = copyFloor(sourcePackets, clips);
    if (copied !== floor) problems.push("copied " + copied + " packets, the GOPs allow " + floor);
  }
  // Only a trim (one clip at speed 1) may copy, and only every packet: the whole-packet trim copy
  // keeps the source's ties as they are. Anything else is a splice smart render must decline.
  const trim = clips.length === 1 && clips[0][2] === 1;
  if (copies === "none" && copied > 0 && !(trim && copied === packets))
    problems.push(
      "copied " + copied + "/" + packets + " packets from a source smart render must decline",
    );
  const last = times.at(-1);
  // WebM stores whole milliseconds, so a last frame shorter than 1 ms is written as 0 ms, and
  // FFmpeg reads a 0 ms block as the track's default duration. Such an output is measured by the
  // length its container records instead.
  const [lastFirst, lastEnd, lastSpeed] = clips.at(-1);
  const lastFrameLength =
    lastEnd > lastFirst ? (ranges.at(-1).end - sourceTimes[lastEnd - 1]) / lastSpeed : Infinity;
  const duration =
    last === undefined
      ? 0
      : format === "webm" && lastFrameLength < 0.001
        ? containerDuration(out) - times[0].time
        : last.time - times[0].time + last.duration;
  if (!(Math.abs(duration - offset) <= 0.0015))
    problems.push(
      "lasts " +
        (Number.isFinite(duration) ? duration.toFixed(4) + " s" : "an unreadable time") +
        ", expected " +
        offset.toFixed(4),
    );
  if (copiedChanged > 0)
    problems.push(copiedChanged + " copied packets don't decode to the source frame they should show");
  return { problems, identical, frames: expected.length };
}

async function main() {
  const only = process.argv.includes("--only")
    ? new RegExp(process.argv[process.argv.indexOf("--only") + 1])
    : null;
  const jsonOut = process.argv.includes("--json")
    ? process.argv[process.argv.indexOf("--json") + 1]
    : null;
  const chromePath = findChrome();
  if (chromePath === null)
    throw new Error("No Chromium found. Set CHROME_PATH or run npx playwright install chromium.");
  const scratch = mkdtempSync(path.join(tmpdir(), "smart-render-"));
  const cleanup = [() => rmSync(scratch, { recursive: true, force: true, maxRetries: 5 })];
  process.on("exit", () => cleanup.toReversed().forEach((fn) => fn()));

  const set = process.argv.includes("--set")
    ? process.argv[process.argv.indexOf("--set") + 1]
    : "default";
  if (set !== "default" && set !== "holdout") throw new Error("--set is default or holdout.");
  const fixtures = process.argv.includes("--fixtures")
    ? process.argv[process.argv.indexOf("--fixtures") + 1]
        .split(",")
        .map((name) => ({ name, format: name.endsWith(".webm") ? "webm" : "mp4", copies: null }))
    : set === "holdout"
      ? readdirSync(path.join(here, "fixtures", HOLDOUT_DIR))
          .filter((name) => name.endsWith(".webm"))
          .toSorted()
          .map((name) => ({ name: HOLDOUT_DIR + "/" + name, format: "webm", copies: "floor" }))
      : FIXTURES;
  if (fixtures.length === 0) throw new Error("No fixtures.");
  const cases = fixtures.flatMap((listed) => {
    const times = packetTimes(path.join(here, "fixtures", listed.name));
    const tied = times.some((packet, index) => index > 0 && packet.time <= times[index - 1].time);
    if (tied && (listed.copies === "some" || listed.copies === "floor"))
      throw new Error(listed.name + " has packets that share a timestamp; see the header.");
    const fixture = tied ? { ...listed, copies: "none" } : listed;
    const count = times.length;
    if (set === "holdout")
      return Object.entries(holdoutEdits(fixture.name, count)).map(([edit, clips]) => ({
        id: fixture.name + " " + edit,
        fixture,
        clips,
      }));
    return Object.entries(EDITS).map(([edit, clips]) => ({
      id: fixture.name + " " + edit,
      fixture,
      clips: clips.map(([first, end, speed]) => [
        Math.round(first * count),
        Math.round(end * count),
        speed,
      ]),
    }));
  }).filter((c) => only === null || only.test(c.id));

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

  const rows = [];
  for (const c of cases) {
    const row = { id: c.id, status: "ok", detail: "", frames: 0, copied: 0, identical: 0 };
    try {
      const result = await withTimeout(
        evaluate(
          "window.bench.runSmart(" +
            JSON.stringify({ name: c.fixture.name, clips: c.clips, format: c.fixture.format }) +
            ")",
        ),
        CASE_TIMEOUT_MS,
        c.id,
      );
      const out = path.join(
        process.env.SMART_KEEP ?? scratch,
        "out-" + rows.length + "." + c.fixture.format,
      );
      writeFileSync(out, Buffer.from(result.outputs[0].base64, "base64"));
      const verdict = check({
        source: path.join(here, "fixtures", c.fixture.name),
        out,
        clips: c.clips,
        ranges: result.ranges,
        copied: result.copied,
        packets: result.packets,
        copies: c.fixture.copies,
        format: c.fixture.format,
      });
      row.frames = verdict.frames;
      row.copied = result.copied;
      row.identical = verdict.identical;
      row.detail = result.detail + ", " + Math.round(result.milliseconds) + " ms";
      if (verdict.problems.length > 0) {
        row.status = "failed";
        row.detail += "; " + verdict.problems.join("; ");
      }
    } catch (cause) {
      row.status = "failed";
      row.detail = cause instanceof Error ? cause.message.split("\n")[0] : String(cause);
    }
    rows.push(row);
    console.warn((row.status === "ok" ? "ok    " : "FAIL  ") + row.id + ": " + row.detail);
  }
  const failing = rows.filter((r) => r.status !== "ok").length;
  const copied = rows.reduce((sum, r) => sum + r.copied, 0);
  const frames = rows.reduce((sum, r) => sum + r.frames, 0);
  if (jsonOut !== null) writeFileSync(jsonOut, JSON.stringify(rows, null, 2));
  process.stdout.write(
    "SMART_E2E copied " + copied + "/" + frames + " frames, failing " + failing + "\nSCORE " + failing + "\n",
  );
  process.exit(failing === 0 ? 0 : 2);
}

main().catch((cause) => {
  console.error(cause);
  process.exit(2);
});
