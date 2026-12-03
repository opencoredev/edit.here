#!/usr/bin/env node
/**
 * Frame-accuracy bench: every step, split, trim, cut and speed change lands on exactly the frame
 * the user saw, and the audio stays on the video, for every frame rate and container in the corpus.
 *
 *   node apps/web/bench/frame-accuracy.mjs [--only <regex>] [--json out.json] [--dist <dir>]
 *
 * The fixtures (make-frame-fixtures.mjs) draw each frame's index as a barcode and beep for 30 ms
 * on every whole second. Each case opens one fixture in the built app in headless Chromium and
 * edits it with the keys a person presses: the arrows to step, I and O for the in and out points,
 * S to split, X to cut, 5 and the speed buttons (reached with Tab and the arrows) for speed, and
 * Ctrl+E to export. After every key the bench reads the barcode of the frame the editor's video
 * shows. Those frames are the truth: the in point is the frame shown when I was pressed, the
 * out point the frame shown when O was pressed, a split starts the new clip on the frame shown.
 * The export is decoded with ffmpeg and its barcodes and beeps are compared with that truth.
 *
 * Score per case (lower is better, target 0):
 *   - step error: after each arrow press, |frame shown - (frame before +/- 1)|;
 *   - frame error: output frames that should not be there plus frames that are missing (so an
 *     in point one frame late costs 1), duplicates, frames out of order and unreadable frames;
 *   - A/V error: for every beep the kept audio should hold, |offset ms| beyond 1 ms between the
 *     beep and the output time of the video it belongs to, divided by 10; a missing beep, or a
 *     beep where none should be, costs 10 (100 ms).
 * A case that fails to run (timeout, no download, a barcode the page can't read) costs 1000.
 *
 * Scorer extension. Twelve more cases cover what the frozen 29 never reach; the frozen cases,
 * their expected outputs and every threshold are unchanged. The "copy" script runs trim-key with
 * MP4 picked in the Export menu, so an H.264 trim takes the packet-copy path next to B-frames.
 * Fixtures in fixtures/frames-ext/ (make-frame-extension.mjs, its own frames.json) add a fixed
 * I B B P file cut where the next P frame decodes first, a keyframe 56 microseconds before the
 * next frame, and one second of picture under six seconds of sound, with the sound running on
 * after the picture or starting a second before it. ["seek", s] clicks the timeline at s seconds;
 * a mark there is on the indexed frame under the playhead, and a barcode on screen that isn't that
 * frame costs the frames between them. "dense-step" steps onto that frame with the arrows.
 * Where no picture covers s, the truth is s itself: I, O and S cut there, the kept audio is scored
 * by its beeps, and a playhead that doesn't stay within half a frame of s costs the frames it moved.
 * ["trimEnd", s, "ArrowRight"] drags the Trim end grip to s seconds, presses the arrow on it and
 * moves focus off it; a mark after it in sound is at the grip's time, scored the same way.
 *
 * Follow-up cases. Two more cases, in their own list, cover bugs found after the extension; the
 * cases above and every threshold are unchanged. "last-step" steps past the last frame of
 * frames-ext/h264-picture.mp4 (the corpus picture without sound, so it runs to the file's end) and
 * back, so Right on the last frame must stay on it and Left must
 * leave it. "hold-out-cut" splits twice, cuts the middle clip and holds the Trim end grip inside
 * that cut: ["holdTrimEnd", s] drags the grip to s seconds without letting go, and the frame
 * shown while held must be the last kept frame before the grip (each frame off costs one), then
 * lets go; the out point is where the grip lands.
 *
 * Before any browser starts, the bench scores two ffmpeg-made exports of a known edit: an exact
 * one must score 0 and one that is a frame late with audio 20 ms early must not. The fixtures
 * must match the SHA-256 in fixtures/frames/frames.json and the case list must match the frozen
 * list. Otherwise it exits 2.
 *
 * Output: "SCORE <n>" on stdout. Exit 0 when every case ran, 2 when any case failed or a check
 * above failed.
 *
 * Chromium: CHROME_PATH, else Playwright's cached chrome-headless-shell or chromium. Needs ffmpeg
 * and ffprobe on PATH.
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
import { CODE_BLOCK, readFrameCode } from "./frame-codes.mjs";
import { resolveServedPath, servedFileInside } from "./serve-path.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const webRoot = path.resolve(here, "..");
const corpusDir = path.join(here, "fixtures", "frames");
const extensionDir = path.join(here, "fixtures", "frames-ext");
const fixturesArg = process.argv.indexOf("--fixtures");
/** --fixtures <dir> runs the four scripts on another set of fixtures (a holdout) made by make-frame-fixtures.mjs --holdout. */
const fixtureDir = fixturesArg < 0 ? corpusDir : path.resolve(process.argv[fixturesArg + 1] ?? ".");

const CASE_TIMEOUT_MS = 180_000;
const TOTAL_TIMEOUT_MS = 40 * 60_000;
const CONCURRENCY = 3;
const FAILED_CASE = 1000;
const MISSED_BEEP = 10;
const AV_TOLERANCE_MS = 1;
const BEEP_SECONDS = 0.03;
const SAMPLE_RATE = 48_000;

// ---------------------------------------------------------------------------------------------
// Frozen corpus and cases

const FIXTURES = {
  "h264-30.mp4": 30,
  "h264-2997.mp4": 30000 / 1001,
  "h264-23976.mp4": 24000 / 1001,
  "h264-5994.mp4": 60000 / 1001,
  "h264-vfr.mp4": 30,
  "vp9-25.webm": 25,
  "av1-60.webm": 60,
};

/**
 * Each script is a list of moves. ["step", seconds] presses an arrow once per frame the seconds
 * span at the file's nominal rate (ArrowLeft when negative); ["stepTo", "key"] steps forward to
 * the first keyframe at or after 1 s; ["key", k] presses one key; ["pick", group, item] Tabs to
 * a toggle group and arrows to an item, then presses Enter. Positions keep clear of the clip
 * edges the app refuses to split at.
 */
const SCRIPTS = {
  trim: [
    ["step", 1.25],
    ["key", "i"],
    ["step", 2.4],
    ["key", "o"],
  ],
  "trim-key": [
    ["stepTo", "key"],
    ["key", "i"],
    ["step", 2.2],
    ["key", "o"],
  ],
  "split-cut": [
    ["step", 1.5],
    ["key", "s"],
    ["step", 1.7],
    ["key", "s"],
    ["step", -0.2],
    ["key", "x"],
  ],
  speed: [
    ["step", 2.2],
    ["key", "s"],
    ["key", "5"],
    ["pick", /^Apply to$/, /^Clip 2\b/],
    ["pick", /speed$/i, /^2×$/],
  ],
  "crop-trim": [
    ["key", "c"],
    ["pick", /^Crop aspect ratio$/, /^1:1$/],
    ["step", 1.1],
    ["key", "i"],
    ["step", 2.5],
    ["key", "o"],
  ],
};

const casesFor = (names) =>
  names.flatMap((name) =>
    ["trim", "trim-key", "split-cut", "speed"].map((script) => ({
      id: name + " " + script,
      name,
      script,
    })),
  );
const CASES = [
  ...casesFor(Object.keys(FIXTURES)),
  { id: "h264-2997.mp4 crop-trim", name: "h264-2997.mp4", script: "crop-trim" },
];
const FROZEN_IDS =
  "h264-30.mp4 trim|h264-30.mp4 trim-key|h264-30.mp4 split-cut|h264-30.mp4 speed|" +
  "h264-2997.mp4 trim|h264-2997.mp4 trim-key|h264-2997.mp4 split-cut|h264-2997.mp4 speed|" +
  "h264-23976.mp4 trim|h264-23976.mp4 trim-key|h264-23976.mp4 split-cut|h264-23976.mp4 speed|" +
  "h264-5994.mp4 trim|h264-5994.mp4 trim-key|h264-5994.mp4 split-cut|h264-5994.mp4 speed|" +
  "h264-vfr.mp4 trim|h264-vfr.mp4 trim-key|h264-vfr.mp4 split-cut|h264-vfr.mp4 speed|" +
  "vp9-25.webm trim|vp9-25.webm trim-key|vp9-25.webm split-cut|vp9-25.webm speed|" +
  "av1-60.webm trim|av1-60.webm trim-key|av1-60.webm split-cut|av1-60.webm speed|" +
  "h264-2997.mp4 crop-trim";
const EXPECTED_CASES = 29;

// ---------------------------------------------------------------------------------------------
// Scorer extension: packet-copy exports, B-frames, clustered VFR keyframes, audio-only spans

const EXTENSION_FIXTURES = {
  "h264-bframes.mp4": 30,
  "h264-dense.mp4": 30,
  "h264-tail.mp4": 30,
  "h264-lead.mp4": 30,
};

const EXTENSION_SCRIPTS = {
  copy: [["format", "MP4"], ...SCRIPTS["trim-key"]],
  // Out on frame 62: frame 63 is a P frame, decoded before the B frames 61 and 62.
  "copy-out": [
    ["format", "MP4"],
    ["step", 62 / 30],
    ["key", "o"],
  ],
  // In on frame 31, 56 microseconds after keyframe 30.
  "copy-in": [
    ["format", "MP4"],
    ["seek", 1.035],
    ["key", "i"],
  ],
  // Right from frame 29 onto 30 and 31, each shown on screen, then in on 31.
  "dense-step": [
    ["format", "MP4"],
    ["seek", 0.98],
    ["step", 2 / 30],
    ["key", "i"],
  ],
  "audio-out": [
    ["seek", 4.5],
    ["key", "o"],
  ],
  "audio-split": [
    ["seek", 4.5],
    ["key", "s"],
    ["key", "x"],
  ],
  "audio-in": [
    ["seek", 0.5],
    ["key", "i"],
  ],
  // Out dragged into the sound before the first picture and nudged onto that picture's start,
  // then marked again with O: the out stays there and the export keeps no picture.
  "audio-out-edge": [
    ["trimEnd", 0.99, "ArrowRight"],
    ["key", "o"],
  ],
};

const EXTENSION_CASES = [
  ...["h264-30.mp4", "h264-2997.mp4", "h264-23976.mp4", "h264-5994.mp4", "h264-vfr.mp4"].map(
    (name) => ({
      id: name + " copy",
      name,
      script: "copy",
      dir: corpusDir,
    }),
  ),
  ...[
    ["h264-bframes.mp4", "copy-out"],
    ["h264-dense.mp4", "copy-in"],
    ["h264-dense.mp4", "dense-step"],
    ["h264-tail.mp4", "audio-out"],
    ["h264-tail.mp4", "audio-split"],
    ["h264-lead.mp4", "audio-in"],
    ["h264-lead.mp4", "audio-out-edge"],
  ].map(([name, script]) => ({
    id: name + " " + script,
    name,
    script,
    dir: extensionDir,
  })),
];
const EXTENSION_IDS =
  "h264-30.mp4 copy|h264-2997.mp4 copy|h264-23976.mp4 copy|h264-5994.mp4 copy|h264-vfr.mp4 copy|" +
  "h264-bframes.mp4 copy-out|h264-dense.mp4 copy-in|h264-dense.mp4 dense-step|" +
  "h264-tail.mp4 audio-out|" +
  "h264-tail.mp4 audio-split|h264-lead.mp4 audio-in|h264-lead.mp4 audio-out-edge";
const EXPECTED_EXTENSION_CASES = 12;

// ---------------------------------------------------------------------------------------------
// Follow-up cases: the last frame of a picture that runs to the end, and a held trim over a cut

const FOLLOWUP_FIXTURES = {
  "h264-picture.mp4": 30,
};

const FOLLOWUP_SCRIPTS = {
  // From frame 178: Right onto the last frame, Right again stays there, then Left twice.
  "last-step": [
    ["seek", 5.95],
    ["step", 2 / 30],
    ["step", -2 / 30],
    ["key", "i"],
  ],
  // Splits at 2 s and 4 s, cuts the middle clip, then holds Trim end at 3.5 s inside that cut.
  "hold-out-cut": [
    ["seek", 2],
    ["key", "s"],
    ["seek", 4],
    ["key", "s"],
    ["seek", 3],
    ["key", "x"],
    ["holdTrimEnd", 3.5],
  ],
};

const FOLLOWUP_CASES = [
  {
    id: "h264-picture.mp4 last-step",
    name: "h264-picture.mp4",
    script: "last-step",
    dir: extensionDir,
  },
  {
    id: "h264-30.mp4 hold-out-cut",
    name: "h264-30.mp4",
    script: "hold-out-cut",
    dir: corpusDir,
  },
];
const FOLLOWUP_IDS = "h264-picture.mp4 last-step|h264-30.mp4 hold-out-cut";
const EXPECTED_FOLLOWUP_CASES = 2;

// ---------------------------------------------------------------------------------------------
// The edit as the user saw it, in frames

/** Kept clips after the moves, as frame ranges [start, end) with their speed, in output order. */
function expectedClips(frameCount, marks) {
  let clips = [{ start: 0, end: frameCount, deleted: false, speed: 1 }];
  const at = (frame) => clips.findIndex((c) => frame >= c.start && frame < c.end);
  const split = (frame) => {
    const index = at(frame);
    const clip = clips[index];
    if (clip === undefined || frame === clip.start) return;
    clips = [
      ...clips.slice(0, index),
      { ...clip, end: frame },
      { ...clip, start: frame },
      ...clips.slice(index + 1),
    ];
  };
  for (const { key, frame, speed } of marks) {
    if (key === "s") split(frame);
    else if (key === "i") {
      split(frame);
      clips = clips.map((c) => (c.end <= frame ? { ...c, deleted: true } : c));
    } else if (key === "o") {
      split(frame + 1);
      clips = clips.map((c) => (c.start > frame ? { ...c, deleted: true } : c));
    } else if (key === "x") {
      const index = at(frame);
      clips = clips.map((c, i) => (i === index ? { ...c, deleted: !c.deleted } : c));
    } else if (key === "speed") {
      const index = at(frame);
      clips = clips.map((c, i) => (i === index ? { ...c, speed } : c));
    }
  }
  return clips.filter((c) => !c.deleted);
}

/**
 * expectedClips in seconds, for scripts whose marks can fall where no picture is. A mark with a
 * time (a seek into audio-only media) cuts at that time; one on a frame cuts at the frame's edges.
 * Each kept clip carries its frame range and, as from/to, its edges in seconds.
 */
function expectedSpans(table, marks) {
  const pictureEnd = table.pictureEnd ?? table.end;
  const startOf = (m) => m.time ?? table.times[m.frame];
  const endOf = (m) =>
    m.time ?? (m.frame + 1 < table.frames ? table.times[m.frame + 1] : pictureEnd);
  let clips = [{ from: 0, to: table.end, deleted: false, speed: 1 }];
  const at = (t) => clips.findIndex((c) => t >= c.from && t < c.to);
  const split = (t) => {
    const index = at(t);
    const clip = clips[index];
    if (clip === undefined || t === clip.from) return;
    clips = [
      ...clips.slice(0, index),
      { ...clip, to: t },
      { ...clip, from: t },
      ...clips.slice(index + 1),
    ];
  };
  for (const m of marks) {
    if (m.key === "s") split(startOf(m));
    else if (m.key === "i") {
      const t = startOf(m);
      split(t);
      clips = clips.map((c) => (c.to <= t ? { ...c, deleted: true } : c));
    } else if (m.key === "o") {
      const t = endOf(m);
      split(t);
      clips = clips.map((c) => (c.from >= t ? { ...c, deleted: true } : c));
    } else if (m.key === "x") {
      const index = at(startOf(m));
      clips = clips.map((c, i) => (i === index ? { ...c, deleted: !c.deleted } : c));
    }
  }
  const firstFrameFrom = (t) => {
    let frame = 0;
    while (frame < table.frames && table.times[frame] < t - 1e-9) frame += 1;
    return frame;
  };
  return clips
    .filter((c) => !c.deleted)
    .map((c) => ({
      ...c,
      start: firstFrameFrom(c.from),
      end: firstFrameFrom(c.to),
    }));
}

// ---------------------------------------------------------------------------------------------
// Decoding an export with ffmpeg

function run(cmd, args, encoding) {
  return execFileSync(cmd, args, {
    maxBuffer: 1 << 30,
    stdio: ["ignore", "pipe", "ignore"],
    ...(encoding ? { encoding } : {}),
  });
}

/** Every video frame of a file in presentation order: its barcode and its time. None without video. */
function decodeFrames(file) {
  const streams = JSON.parse(
    run(
      "ffprobe",
      ["-v", "error", "-select_streams", "v", "-show_entries", "stream=index", "-of", "json", file],
      "utf8",
    ),
  ).streams;
  if (streams.length === 0) return [];
  const probe = JSON.parse(
    run(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "frame=best_effort_timestamp_time",
        "-of",
        "json",
        file,
      ],
      "utf8",
    ),
  );
  const raw = run("ffmpeg", [
    "-v",
    "error",
    "-i",
    file,
    "-map",
    "0:v:0",
    "-fps_mode",
    "passthrough",
    "-vf",
    "crop=" +
      CODE_BLOCK +
      ":" +
      CODE_BLOCK +
      ":(iw-" +
      CODE_BLOCK +
      ")/2:(ih-" +
      CODE_BLOCK +
      ")/2",
    "-f",
    "rawvideo",
    "-pix_fmt",
    "gray",
    "-",
  ]);
  const size = CODE_BLOCK * CODE_BLOCK;
  const count = Math.floor(raw.length / size);
  if (count !== probe.frames.length)
    throw new Error("ffmpeg decoded " + count + " frames, ffprobe " + probe.frames.length);
  return probe.frames.map((frame, i) => ({
    code: readFrameCode(raw.subarray(i * size, (i + 1) * size)),
    time: Number(frame.best_effort_timestamp_time),
  }));
}

/** Start times of the beeps in a file's first audio track, on the container's timeline. */
function decodeBeeps(file) {
  const streams = JSON.parse(
    run(
      "ffprobe",
      ["-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "json", file],
      "utf8",
    ),
  ).streams;
  if (streams.length === 0) return null;
  const raw = run("ffmpeg", [
    "-v",
    "error",
    "-copyts",
    "-i",
    file,
    "-map",
    "0:a:0",
    "-af",
    "aresample=async=1:first_pts=0",
    "-ac",
    "1",
    "-ar",
    String(SAMPLE_RATE),
    "-f",
    "f32le",
    "-",
  ]);
  const samples = new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.length / 4));
  const onsets = [];
  let lastLoud = -Infinity;
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]) < 0.2) continue;
    if (i - lastLoud > 0.3 * SAMPLE_RATE) {
      let j = i;
      while (j > i - 48 && j > 0 && Math.abs(samples[j - 1]) >= 0.01) j--;
      onsets.push(j / SAMPLE_RATE);
    }
    lastLoud = i;
  }
  return onsets;
}

// ---------------------------------------------------------------------------------------------
// Scoring one export against the frames the user saw

function scoreExport({ table, clips, frames, beeps }) {
  const notes = [];
  const expected = clips.flatMap((c) =>
    Array.from({ length: c.end - c.start }, (_, k) => c.start + k),
  );
  const codes = frames.map((f) => f.code);
  const unreadable = codes.filter((c) => c < 0).length;
  const want = new Map();
  for (const f of expected) want.set(f, (want.get(f) ?? 0) + 1);
  let extra = 0;
  for (const c of codes) {
    if (c < 0) continue;
    const left = want.get(c) ?? 0;
    if (left > 0) want.set(c, left - 1);
    else extra += 1;
  }
  const missing = [...want.values()].reduce((n, v) => n + v, 0);
  let disorder = 0;
  for (let i = 1; i < codes.length; i++) {
    if (codes[i] >= 0 && codes[i - 1] >= 0 && codes[i] <= codes[i - 1]) disorder += 1;
  }
  const frameError = extra + missing + disorder + unreadable;
  if (frameError > 0) {
    const firsts = clips.map((c) => c.start + "-" + (c.end - 1)).join(",");
    notes.push(
      "frames: want " +
        firsts +
        ", got " +
        runs(codes) +
        " (extra " +
        extra +
        ", missing " +
        missing +
        ", disorder " +
        disorder +
        ", unreadable " +
        unreadable +
        ")",
    );
  }

  // Beeps: each whole second the kept audio holds fully, placed relative to its own video frame.
  let avError = 0;
  const offsets = [];
  const used = new Set();
  const optional = [];
  if (beeps === null) {
    notes.push("no audio track");
  }
  const end = (frame) => (frame < table.frames ? table.times[frame] : table.end);
  // Clips from expectedSpans carry their edges in seconds; the frozen cases' clips don't.
  const from = (clip) => clip.from ?? end(clip.start);
  const to = (clip) => clip.to ?? end(clip.end);
  // A kept clip with no picture (sound before the first frame or after the last) places its beeps
  // by the output time of its sound, the kept clips before it laid end to end.
  const soundAt = (clip, k) =>
    clips
      .slice(0, clips.indexOf(clip))
      .reduce((t, c) => t + (to(c) - from(c)) / c.speed, (k - from(clip)) / clip.speed);
  for (let k = 0; k < Math.ceil(table.end); k++) {
    const clip = clips.find((c) => k + BEEP_SECONDS > from(c) && k < to(c));
    if (clip === undefined) continue;
    let frame = 0;
    while (frame + 1 < table.frames && table.times[frame + 1] <= k + 1e-9) frame += 1;
    const whole =
      k >= from(clip) - 1e-9 && k + BEEP_SECONDS <= to(clip) + 1e-9 && frame >= clip.start;
    const anchor = frame >= clip.start ? frame : clip.start;
    const out = frames.find((f) => f.code === anchor);
    if (out === undefined && clip.end > clip.start) {
      if (whole) offsets.push(k + "s: frame " + anchor + " missing");
      continue;
    }
    const at =
      out === undefined || clip.end === clip.start
        ? soundAt(clip, k)
        : out.time + (k - table.times[anchor]) / clip.speed;
    if (!whole) {
      optional.push(at);
      continue;
    }
    if (beeps === null) {
      avError += MISSED_BEEP;
      continue;
    }
    let best = -1;
    for (let i = 0; i < beeps.length; i++) {
      if (used.has(i) || Math.abs(beeps[i] - at) > 0.25) continue;
      if (best < 0 || Math.abs(beeps[i] - at) < Math.abs(beeps[best] - at)) best = i;
    }
    if (best < 0) {
      avError += MISSED_BEEP;
      offsets.push(k + "s: no beep");
      continue;
    }
    used.add(best);
    const ms = (beeps[best] - at) * 1000;
    if (Math.abs(ms) > AV_TOLERANCE_MS) {
      avError += (Math.abs(ms) - AV_TOLERANCE_MS) / 10;
      offsets.push(k + "s: " + (ms > 0 ? "+" : "") + ms.toFixed(1) + " ms");
    }
  }
  for (let i = 0; i < (beeps ?? []).length; i++) {
    if (used.has(i) || optional.some((t) => Math.abs(beeps[i] - t) < 0.1)) continue;
    avError += MISSED_BEEP;
    offsets.push("stray beep at " + beeps[i].toFixed(3) + " s");
  }
  if (offsets.length > 0) notes.push("a/v: " + offsets.join(", "));
  return { frameError, avError, notes };
}

/** "0-36,40-90" for a list of frame codes. */
function runs(codes) {
  const parts = [];
  let start = 0;
  for (let i = 1; i <= codes.length; i++) {
    if (i < codes.length && codes[i] === codes[i - 1] + 1) continue;
    parts.push(start === i - 1 ? String(codes[start]) : codes[start] + "-" + codes[i - 1]);
    start = i;
  }
  return parts.join(",");
}

// ---------------------------------------------------------------------------------------------
// The scorer must see a one-frame slip and a 20 ms audio slip, or a 0 means nothing.

function selfTest(table, scratch) {
  const name = "h264-30.mp4";
  const t = table[name];
  const sha = createHash("sha256")
    .update(readFileSync(path.join(corpusDir, name)))
    .digest("hex");
  if (t?.sha256 !== sha) throw new Error("Fixture " + name + " does not match frames.json");
  const clips = [{ start: 37, end: 110, deleted: false, speed: 1 }];
  const make = (file, first, audioShift) => {
    const from = t.times[first];
    const to = t.times[clips[0].end];
    run("ffmpeg", [
      "-v",
      "error",
      "-y",
      "-i",
      path.join(corpusDir, name),
      "-filter_complex",
      "[0:v]trim=start_frame=" +
        first +
        ":end_frame=" +
        clips[0].end +
        ",setpts=PTS-STARTPTS[v];" +
        "[0:a]atrim=start=" +
        (from + audioShift) +
        ":end=" +
        (to + audioShift) +
        ",asetpts=PTS-STARTPTS[a]",
      "-map",
      "[v]",
      "-map",
      "[a]",
      "-c:v",
      "libx264",
      "-crf",
      "20",
      "-c:a",
      "aac",
      file,
    ]);
    return scoreExport({
      table: t,
      clips,
      frames: decodeFrames(file),
      beeps: decodeBeeps(file),
    });
  };
  const exact = make(path.join(scratch, "exact.mp4"), 37, 0);
  const slipped = make(path.join(scratch, "slipped.mp4"), 38, 0.02);
  if (exact.frameError !== 0 || exact.avError !== 0)
    throw new Error("Self-test: an exact export scored " + JSON.stringify(exact));
  if (slipped.frameError < 1 || slipped.avError < 1.5)
    throw new Error(
      "Self-test: a slipped export scored " + JSON.stringify(slipped) + "; the scorer is blind",
    );
}

// ---------------------------------------------------------------------------------------------
// Browser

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
      socket.send(
        JSON.stringify({
          id,
          method,
          params,
          ...(sessionId ? { sessionId } : {}),
        }),
      );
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

function serveDist(dist) {
  const types = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
    ".png": "image/png",
    ".json": "application/json",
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

const KEYS = {
  ArrowRight: {
    key: "ArrowRight",
    code: "ArrowRight",
    windowsVirtualKeyCode: 39,
  },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  "Ctrl+E": { key: "e", code: "KeyE", windowsVirtualKeyCode: 69, modifiers: 2 },
};
const keyEvent = (name) =>
  KEYS[name] ??
  (/^[a-z]$/.test(name)
    ? {
        key: name,
        code: "Key" + name.toUpperCase(),
        windowsVirtualKeyCode: name.toUpperCase().charCodeAt(0),
        text: name,
      }
    : {
        key: name,
        code: "Digit" + name,
        windowsVirtualKeyCode: name.charCodeAt(0),
        text: name,
      });

/**
 * In-page reads. `shown()` is the barcode of the frame the editor's video shows once it has
 * settled (no seek running and the same frame on two reads), or -1.
 */
const PAGE = String.raw`
(() => {
  if (window.__fa) return;
  const read = (${readFrameCode.toString()});
  const canvas = document.createElement("canvas");
  canvas.width = ${CODE_BLOCK};
  canvas.height = ${CODE_BLOCK};
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const video = () => document.querySelector("video");
  const code = () => {
    const v = video();
    if (!v || v.readyState < 2) return -2;
    const b = ${CODE_BLOCK};
    ctx.drawImage(v, (v.videoWidth - b) / 2, (v.videoHeight - b) / 2, b, b, 0, 0, b, b);
    const rgba = ctx.getImageData(0, 0, b, b).data;
    const luma = new Uint8Array(b * b);
    for (let i = 0; i < luma.length; i++)
      luma[i] = Math.round(0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2]);
    return read(luma);
  };
  const frame = () => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 16)));
  window.__fa = {
    ready: () => Boolean(document.querySelector('[aria-label="Video tools"]')) && code() >= 0,
    async shown() {
      let last = -3;
      for (let i = 0; i < 200; i++) {
        await frame();
        const v = video();
        if (!v || v.seeking) { last = -3; continue; }
        const now = code();
        if (now >= 0 && now === last) return now;
        last = now;
      }
      return -1;
    },
    active() {
      const el = document.activeElement;
      if (!el || el === document.body) return null;
      const name = (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ");
      const g = el.parentElement && el.parentElement.closest("[role=group],[role=radiogroup],[role=toolbar]");
      return { name, group: g ? (g.getAttribute("aria-label") || "").trim() : "" };
    },
    blur() {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    },
  };
})()`;

async function openCase(env, c) {
  const { browser, origin, scratch } = env;
  const cleanup = [];
  const downloads = [];
  const { browserContextId } = await browser.send("Target.createBrowserContext", {
    disposeOnDetach: true,
  });
  cleanup.push(() =>
    browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {}),
  );
  const downloadDir = path.join(scratch, "downloads", c.id.replace(/\W+/g, "-"));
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
  const { sessionId } = await browser.send("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  cleanup.push(
    browser.on((method, params) => {
      if (method === "Browser.downloadWillBegin" && params.frameId === targetId)
        downloads.push({
          guid: params.guid,
          name: params.suggestedFilename,
          done: false,
        });
      else if (method === "Browser.downloadProgress" && params.state === "completed") {
        const d = downloads.find((x) => x.guid === params.guid);
        if (d) d.done = true;
      }
    }),
  );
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
  const fa = (call) => evaluate(PAGE + ";window.__fa." + call);
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.setBypassServiceWorker", { bypass: true });
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await send("Emulation.setDeviceMetricsOverride", {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await send("Page.navigate", { url: origin + "/" });
  const input = await waitFor(async () => {
    const { root } = await send("DOM.getDocument", { depth: -1 });
    const { nodeId } = await send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: 'input[type="file"]',
    });
    return nodeId || null;
  }, 30_000);
  if (input === null) throw new Error("Home never showed a file input");
  await send("DOM.setFileInputFiles", {
    files: [path.join(c.dir ?? fixtureDir, c.name)],
    nodeId: input,
  });
  if (!(await waitFor(() => fa("ready()").catch(() => false), 60_000)))
    throw new Error("the video editor never showed a readable frame");
  await fa("blur()");
  const press = async (name) => {
    const event = keyEvent(name);
    await send("Input.dispatchKeyEvent", {
      type: event.text === undefined ? "rawKeyDown" : "keyDown",
      ...event,
    });
    await send("Input.dispatchKeyEvent", {
      type: "keyUp",
      ...event,
      text: undefined,
    });
  };
  /** A left click at a point in CSS pixels, as a mouse sends it. */
  const click = async (x, y) => {
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
      await send("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        button: type === "mouseMoved" ? "none" : "left",
        buttons: type === "mousePressed" ? 1 : 0,
        clickCount: type === "mouseMoved" ? 0 : 1,
      });
  };
  /**
   * A left-button press at one point and a few moves to another in CSS pixels. Returns the
   * release.
   */
  const hold = async (from, to) => {
    const at = (type, x, buttons) =>
      send("Input.dispatchMouseEvent", {
        type,
        x,
        y: from.y,
        button: type === "mouseMoved" && buttons === 0 ? "none" : "left",
        buttons,
        clickCount: type === "mouseMoved" ? 0 : 1,
      });
    await at("mouseMoved", from.x, 0);
    await at("mousePressed", from.x, 1);
    for (let i = 1; i <= 8; i++) {
      await at("mouseMoved", from.x + ((to.x - from.x) * i) / 8, 1);
      await sleep(16);
    }
    return () => at("mouseReleased", to.x, 0);
  };
  /** A left-button drag from one point to another in CSS pixels, in a few moves. */
  const drag = async (from, to) => {
    const release = await hold(from, to);
    await release();
  };
  return {
    press,
    click,
    hold,
    drag,
    fa,
    evaluate,
    downloads,
    downloadDir,
    close: async () => {
      for (const fn of cleanup.toReversed()) await fn();
    },
  };
}

async function runCase(env, c) {
  const table = env.table[c.name];
  const [num, den = "1"] = table.rate.split("/");
  const fps =
    FIXTURES[c.name] ??
    EXTENSION_FIXTURES[c.name] ??
    FOLLOWUP_FIXTURES[c.name] ??
    Number(num) / Number(den);
  const s = await openCase(env, c);
  try {
    let shown = await s.fa("shown()");
    if (shown !== 0) throw new Error("the editor opened on frame " + shown + ", not 0");
    let stepError = 0;
    const stepNotes = [];
    const marks = [];
    // Seconds clicked on the timeline where no picture is, until the next step moves off it.
    let audioOnlyAt = null;
    // The indexed frame under the playhead after a timeline click, until the next step. Chromium
    // can keep showing a picture that lasts microseconds past its end, so a click marks the frame
    // the editor's playhead is in rather than the barcode on screen.
    let seekFrame = null;
    const step = async (direction) => {
      audioOnlyAt = null;
      seekFrame = null;
      await s.press(direction > 0 ? "ArrowRight" : "ArrowLeft");
      const now = await s.fa("shown()");
      if (now < 0) throw new Error("no readable frame after a step from " + shown);
      const want = Math.min(table.frames - 1, Math.max(0, shown + direction));
      if (now !== want) {
        stepError += Math.abs(now - want);
        if (stepNotes.length < 4) stepNotes.push(shown + "→" + now);
      }
      shown = now;
    };
    for (const move of SCRIPTS[c.script] ??
      EXTENSION_SCRIPTS[c.script] ??
      FOLLOWUP_SCRIPTS[c.script]) {
      const [kind, a, b] = move;
      if (kind === "step") {
        const n = Math.round(Math.abs(a) * fps);
        for (let i = 0; i < n; i++) await step(Math.sign(a));
      } else if (kind === "stepTo") {
        const target = table.keyframes.find((k) => table.times[k] >= 1 - 1e-9);
        for (let i = 0; i < table.frames; i++) {
          if (shown >= target) break;
          await step(1);
        }
      } else if (kind === "key") {
        await s.press(a);
        await sleep(150);
        marks.push({
          key: a === "5" || a === "c" ? "tool" : a,
          frame: seekFrame ?? shown,
          time: audioOnlyAt,
        });
      } else if (kind === "seek") {
        const box = await s.evaluate(
          "(() => { const t = document.querySelector('[role=slider][aria-label=Timeline]');" +
            " if (!t) return null; const r = t.getBoundingClientRect();" +
            " return { left: r.left, top: r.top, width: r.width, height: r.height," +
            " duration: Number(t.getAttribute('aria-valuemax')) }; })()",
        );
        if (box === null) throw new Error("no timeline to click");
        await s.click(box.left + (a / box.duration) * box.width, box.top + box.height / 2);
        await sleep(150);
        await s.fa("blur()");
        shown = await s.fa("shown()");
        if (shown < 0) throw new Error("no readable frame after a seek to " + a + " s");
        const now = await s.evaluate(
          "Number(document.querySelector('[role=slider][aria-label=Timeline]')" +
            ".getAttribute('aria-valuenow'))",
        );
        const pictureEnd = table.pictureEnd ?? table.end;
        if (a >= table.times[0] && a < pictureEnd) {
          seekFrame = table.times.findLastIndex((t) => t <= now + 5e-4);
          if (shown !== seekFrame) {
            stepError += Math.abs(shown - seekFrame);
            if (stepNotes.length < 4) stepNotes.push("seek " + a + "→" + shown + "≠" + seekFrame);
          }
        } else {
          audioOnlyAt = a;
          const moved = Math.round(Math.abs(now - a) * fps);
          if (moved > 0) {
            stepError += moved;
            stepNotes.push("seek " + a + "→" + now);
          }
        }
      } else if (kind === "trimEnd") {
        const box = await s.evaluate(
          "(() => { const t = document.querySelector('[role=slider][aria-label=Timeline]');" +
            " const g = document.querySelector('[role=slider][aria-label=\"Trim end\"]');" +
            " if (!t || !g) return null; const r = t.getBoundingClientRect();" +
            " const h = g.getBoundingClientRect();" +
            " return { left: r.left, width: r.width, duration: Number(t.getAttribute('aria-valuemax'))," +
            " x: h.left + h.width / 2, y: h.top + h.height / 2," +
            " out: Number(g.getAttribute('aria-valuenow')) }; })()",
        );
        if (box === null) throw new Error("no Trim end grip to drag");
        const dx = ((a - box.out) / box.duration) * box.width;
        await s.drag({ x: box.x, y: box.y }, { x: box.x + dx, y: box.y });
        await sleep(150);
        await s.press(b);
        await sleep(150);
        await s.fa("blur()");
        shown = await s.fa("shown()");
        const read = await s.evaluate(
          "(() => ({ grip: Number(document.querySelector('[role=slider][aria-label=\"Trim end\"]')" +
            ".getAttribute('aria-valuenow')), now: Number(document.querySelector(" +
            "'[role=slider][aria-label=Timeline]').getAttribute('aria-valuenow')) }))()",
        );
        if (read.grip !== table.times[0])
          throw new Error("Trim end landed at " + read.grip + " s, not on the first picture");
        audioOnlyAt = read.grip;
        seekFrame = null;
        const moved = Math.round(Math.abs(read.now - read.grip) * fps);
        if (moved > 0) {
          stepError += moved;
          stepNotes.push("trim end " + read.grip + "→" + read.now);
        }
      } else if (kind === "holdTrimEnd") {
        const grip = () =>
          s.evaluate(
            "Number(document.querySelector('[role=slider][aria-label=\"Trim end\"]')" +
              ".getAttribute('aria-valuenow'))",
          );
        const box = await s.evaluate(
          "(() => { const t = document.querySelector('[role=slider][aria-label=Timeline]');" +
            " const g = document.querySelector('[role=slider][aria-label=\"Trim end\"]');" +
            " if (!t || !g) return null; const r = t.getBoundingClientRect();" +
            " const h = g.getBoundingClientRect();" +
            " return { width: r.width, duration: Number(t.getAttribute('aria-valuemax'))," +
            " x: h.left + h.width / 2, y: h.top + h.height / 2," +
            " out: Number(g.getAttribute('aria-valuenow')) }; })()",
        );
        if (box === null) throw new Error("no Trim end grip to hold");
        const dx = ((a - box.out) / box.duration) * box.width;
        const release = await s.hold({ x: box.x, y: box.y }, { x: box.x + dx, y: box.y });
        await sleep(150);
        const held = await s.fa("shown()");
        const heldAt = await grip();
        await release();
        await sleep(150);
        await s.fa("blur()");
        shown = await s.fa("shown()");
        // The grip reads in milliseconds; a frame start within one is that frame's start.
        const exact = (t) => table.times.find((x) => Math.abs(x - t) < 5e-4) ?? t;
        const before = table.times.findLastIndex((t) => t < exact(heldAt) - 1e-9);
        const kept = expectedSpans(table, marks).filter((span) => span.start <= before);
        const want = Math.max(-1, ...kept.map((span) => Math.min(span.end - 1, before)));
        if (held !== want) {
          stepError += Math.abs(held - want);
          if (stepNotes.length < 4)
            stepNotes.push("held trim end " + heldAt + "→" + held + "≠" + want);
        }
        marks.push({ key: "o", frame: shown, time: exact(await grip()) });
        audioOnlyAt = null;
        seekFrame = null;
      } else if (kind === "format") {
        const center = (selector, text) =>
          s.evaluate(
            "(() => { const el = [...document.querySelectorAll(" +
              JSON.stringify(selector) +
              ")].find((e) => " +
              JSON.stringify(text ?? "") +
              " === '' || e.textContent.trim() === " +
              JSON.stringify(text ?? "") +
              "); if (!el) return null; const r = el.getBoundingClientRect();" +
              " return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()",
          );
        const chevron = await center('[aria-label="Export format"]');
        if (chevron === null) throw new Error("no Export format menu");
        await s.click(chevron.x, chevron.y);
        const item = await waitFor(() => center('[role="menuitemradio"]', a), 5_000);
        if (item === null) throw new Error("no " + a + " in the Export format menu");
        await s.click(item.x, item.y);
        const picked = await waitFor(
          () => s.evaluate("Boolean(document.querySelector('[aria-label=\"Export " + a + "\"]'))"),
          5_000,
        );
        if (!picked) throw new Error("the Export button never switched to " + a);
        await sleep(150);
        await s.fa("blur()");
      } else if (kind === "pick") {
        let active = null;
        for (let i = 0; i < 80; i++) {
          await s.press("Tab");
          active = await s.fa("active()");
          if (active !== null && a.test(active.group)) break;
        }
        if (active === null || !a.test(active.group)) throw new Error("Tab never reached " + a);
        for (let i = 0; i < 10 && !b.test(active?.name ?? ""); i++) {
          await s.press("ArrowRight");
          active = await s.fa("active()");
        }
        if (!b.test(active?.name ?? "")) throw new Error("arrows never reached " + b);
        await s.press("Enter");
        await sleep(150);
        await s.fa("blur()");
        const speed = /^([\d.]+)×$/.exec(active.name);
        if (speed) marks.push({ key: "speed", frame: shown, speed: Number(speed[1]) });
        const after = await s.fa("shown()");
        if (after !== shown)
          throw new Error("picking " + b + " moved the frame from " + shown + " to " + after);
      }
    }
    await s.press("Ctrl+E");
    const download = await waitFor(() => s.downloads.find((d) => d.done), 150_000);
    if (!download) throw new Error("the export never downloaded");
    const file = path.join(s.downloadDir, download.guid);
    const clips = c.script.startsWith("audio-")
      ? expectedSpans(table, marks)
      : expectedClips(table.frames, marks);
    const scored = scoreExport({
      table,
      clips,
      frames: decodeFrames(file),
      beeps: decodeBeeps(file),
    });
    return {
      stepError,
      ...scored,
      notes: [...(stepNotes.length ? ["steps: " + stepNotes.join(" ")] : []), ...scored.notes],
      detail:
        "marks " +
        marks
          .filter((m) => m.key !== "tool")
          .map((m) => m.key + "@" + (typeof m.time === "number" ? m.time + "s" : m.frame))
          .join(" ") +
        ", " +
        path.extname(download.name).slice(1),
    };
  } finally {
    await s.close();
  }
}

// ---------------------------------------------------------------------------------------------

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? null : (process.argv[i + 1] ?? null);
};

async function main() {
  const holdout = fixtureDir !== corpusDir;
  if (
    CASES.map((c) => c.id).join("|") !== FROZEN_IDS ||
    CASES.length !== EXPECTED_CASES ||
    EXTENSION_CASES.map((c) => c.id).join("|") !== EXTENSION_IDS ||
    EXTENSION_CASES.length !== EXPECTED_EXTENSION_CASES ||
    FOLLOWUP_CASES.map((c) => c.id).join("|") !== FOLLOWUP_IDS ||
    FOLLOWUP_CASES.length !== EXPECTED_FOLLOWUP_CASES
  ) {
    process.stdout.write(
      "SCORE " +
        (EXPECTED_CASES + EXPECTED_EXTENSION_CASES + EXPECTED_FOLLOWUP_CASES) * FAILED_CASE +
        " (CASE LIST CHANGED)\n",
    );
    return 2;
  }
  const corpus = JSON.parse(readFileSync(path.join(corpusDir, "frames.json"), "utf8"));
  const extension = JSON.parse(readFileSync(path.join(extensionDir, "frames.json"), "utf8"));
  const table = holdout
    ? JSON.parse(readFileSync(path.join(fixtureDir, "frames.json"), "utf8"))
    : { ...corpus, ...extension };
  const cases = holdout
    ? casesFor(Object.keys(table))
    : [...CASES, ...EXTENSION_CASES, ...FOLLOWUP_CASES];
  if (cases.length === 0) throw new Error("No fixtures in " + fixtureDir);
  const fixtureFiles = holdout
    ? Object.keys(table).map((name) => [fixtureDir, name])
    : [
        ...Object.keys(FIXTURES).map((name) => [corpusDir, name]),
        ...Object.keys(EXTENSION_FIXTURES).map((name) => [extensionDir, name]),
        ...Object.keys(FOLLOWUP_FIXTURES).map((name) => [extensionDir, name]),
      ];
  for (const [dir, name] of fixtureFiles) {
    const sha = createHash("sha256")
      .update(readFileSync(path.join(dir, name)))
      .digest("hex");
    if (table[name]?.sha256 !== sha)
      throw new Error("Fixture " + name + " does not match frames.json");
  }
  const only = arg("--only") === null ? null : new RegExp(arg("--only"));
  const jsonOut = arg("--json");
  const chromePath = findChrome();
  if (chromePath === null)
    throw new Error("No Chromium found. Set CHROME_PATH or run npx playwright install chromium.");

  const scratch = mkdtempSync(path.join(tmpdir(), "frame-accuracy-"));
  const cleanup = [() => rmSync(scratch, { recursive: true, force: true })];
  process.on("exit", () => cleanup.toReversed().forEach((fn) => fn()));

  selfTest(corpus, scratch);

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
  const server = await serveDist(path.resolve(dist));
  cleanup.push(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;

  const chrome = spawn(
    chromePath,
    [
      "--headless",
      "--no-sandbox",
      "--no-first-run",
      "--autoplay-policy=no-user-gesture-required",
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
  const env = { browser, origin, scratch, table };

  const rows = Array.from({ length: cases.length });
  let next = 0;
  const worker = async () => {
    while (next < cases.length) {
      const index = next++;
      const c = cases[index];
      if (only !== null && !only.test(c.id)) {
        rows[index] = {
          id: c.id,
          status: "skipped",
          score: FAILED_CASE,
          notes: ["not run (--only)"],
        };
        continue;
      }
      const started = Date.now();
      let row;
      try {
        const r = await withTimeout(runCase(env, c), CASE_TIMEOUT_MS, c.id);
        const score = r.stepError + r.frameError + r.avError;
        row = { id: c.id, status: "ok", score, ...r };
      } catch (cause) {
        row = {
          id: c.id,
          status: "failed",
          score: FAILED_CASE,
          notes: [cause instanceof Error ? cause.message.split("\n")[0] : String(cause)],
        };
      }
      row.seconds = Math.round((Date.now() - started) / 1000);
      rows[index] = row;
      console.warn(
        (row.status !== "ok" ? "FAIL " : row.score === 0 ? "ok   " : "off  ") +
          c.id.padEnd(26) +
          " " +
          row.score.toFixed(1).padStart(7) +
          (row.status === "ok"
            ? "  [step " +
              row.stepError +
              ", frames " +
              row.frameError +
              ", a/v " +
              row.avError.toFixed(1) +
              "; " +
              row.detail +
              "]"
            : "") +
          (row.notes.length ? "  " + row.notes.join("; ") : ""),
      );
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const total = rows.reduce((n, r) => n + r.score, 0);
  const failed = rows.filter((r) => r.status !== "ok");
  if (jsonOut)
    writeFileSync(
      jsonOut,
      JSON.stringify({ browser: browserVersion, score: total, rows }, null, 2),
    );
  console.warn(
    "\n" +
      browserVersion +
      ": " +
      rows.length +
      " cases, " +
      failed.length +
      " not ok, " +
      rows.filter((r) => r.status === "ok" && r.score === 0).length +
      " exact",
  );
  process.stdout.write(
    "SCORE " +
      total.toFixed(1) +
      (failed.length > 0 ? " (INCOMPLETE: " + failed.length + " cases not ok)" : "") +
      "\n",
  );
  return failed.length > 0 ? 2 : 0;
}

withTimeout(main(), TOTAL_TIMEOUT_MS, "Bench").then(
  (code) => process.exit(code),
  (cause) => {
    console.error(cause instanceof Error ? cause.message : cause);
    process.stdout.write("SCORE " + EXPECTED_CASES * FAILED_CASE + " (ERROR)\n");
    process.exit(2);
  },
);
