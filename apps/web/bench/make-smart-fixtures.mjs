#!/usr/bin/env node
/**
 * Builds the smart-render fixtures that bench/smart-render.mjs runs and make-smart-gops.mjs maps,
 * from the frozen frame corpus (barcoded frames), with single-threaded libvpx and bit-exact muxing
 * so a rerun on the same FFmpeg build writes the same bytes (each file's SHA-256 is printed).
 *
 *   fixtures/smart/vp9-shared-key-time.webm  25 fps VP9 whose keyframes 19 and 20 share the
 *       timestamp 0.760 s and whose frame 21 follows at 0.761 s, so the editor spreads the tied
 *       frames 0.5 ms apart. Smart render must decline it: a time can't name one of the two packets.
 *   fixtures/smart/vp9-short-last.mp4        25 fps VP9 in MP4 (timescale 25000) whose last frame lasts
 *       10/25000 s (0.4 ms), less than the half millisecond the export treats as one time, so a
 *       cut at that frame's start and the end of the track are two boundaries 0.4 ms apart.
 *   fixtures/smart-holdout/*.webm            VP9 sources the smart path was never tuned on, for the
 *       planner holdout (SMART_SET=holdout) and the end-to-end holdout (bench:smart --set holdout).
 *
 *   node apps/web/bench/make-smart-fixtures.mjs   (needs ffmpeg with libvpx and libopus)
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname);
const fixtures = path.join(here, "fixtures");
const scratch = mkdtempSync(path.join(tmpdir(), "smart-fixtures-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

const BITEXACT = ["-map_metadata", "-1", "-fflags", "+bitexact", "-flags:v", "+bitexact"];
const VP9 = [
  "-c:v",
  "libvpx-vp9",
  "-threads",
  "1",
  "-row-mt",
  "0",
  "-deadline",
  "good",
  "-cpu-used",
  "4",
  "-b:v",
  "0",
];
const ffmpeg = (args) =>
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    maxBuffer: 64 * 1024 * 1024,
  });
const keysAt = (frames) => "expr:" + frames.map((n) => "eq(n," + n + ")").join("+");

function write(name, build) {
  const out = path.join(fixtures, name);
  mkdirSync(path.dirname(out), { recursive: true });
  build(out);
  const sha = createHash("sha256").update(readFileSync(out)).digest("hex");
  console.warn(name + " " + sha);
}

write("smart/vp9-shared-key-time.webm", (out) => {
  const encoded = path.join(scratch, "shared.webm");
  ffmpeg([
    "-i",
    path.join(fixtures, "frames", "vp9-25.webm"),
    "-map",
    "0:v",
    "-frames:v",
    "75",
    "-vf",
    "scale=320:180",
    ...VP9,
    "-crf",
    "40",
    "-g",
    "1000",
    "-auto-alt-ref",
    "0",
    "-lag-in-frames",
    "0",
    "-force_key_frames",
    keysAt([0, 19, 20, 50]),
    ...BITEXACT,
    encoded,
  ]);
  // Keyframe 20 takes keyframe 19's 760 ms and frame 21 starts at 761 ms (WebM ticks are 1 ms).
  ffmpeg([
    "-i",
    encoded,
    "-map",
    "0:v",
    "-c",
    "copy",
    "-bsf:v",
    "setts=ts=if(eq(N\\,20)\\,760\\,if(eq(N\\,21)\\,761\\,TS))",
    ...BITEXACT,
    out,
  ]);
});

write("smart/vp9-short-last.mp4", (out) => {
  const encoded = path.join(scratch, "short-last.mp4");
  ffmpeg([
    "-i",
    path.join(fixtures, "frames", "vp9-25.webm"),
    "-map",
    "0:v",
    "-frames:v",
    "75",
    "-vf",
    "scale=320:180",
    ...VP9,
    "-crf",
    "40",
    "-g",
    "25",
    "-keyint_min",
    "25",
    "-auto-alt-ref",
    "0",
    "-lag-in-frames",
    "0",
    "-video_track_timescale",
    "25000",
    ...BITEXACT,
    encoded,
  ]);
  // Frame 74 (2.960 s) lasts 10 ticks of 1/25000 s instead of 1000.
  ffmpeg([
    "-i",
    encoded,
    "-map",
    "0:v",
    "-c",
    "copy",
    "-bsf:v",
    "setts=duration=if(eq(N\\,74)\\,10\\,DURATION)",
    "-video_track_timescale",
    "25000",
    ...BITEXACT,
    out,
  ]);
});

const corpus = path.join(fixtures, "frames", "h264-30.mp4");
const HOLDOUT = [
  {
    // Short fixed GOPs and Opus audio.
    name: "vp9-30-gop12.webm",
    args: [
      "-vf",
      "scale=320:180",
      "-g",
      "12",
      "-keyint_min",
      "12",
      "-crf",
      "38",
      "-auto-alt-ref",
      "0",
      "-lag-in-frames",
      "0",
      "-c:a",
      "libopus",
      "-b:a",
      "64k",
    ],
  },
  {
    // 24 fps (frames dropped from the 30 fps corpus), hidden altref frames, keyframes at odd places.
    name: "vp9-24-altref.webm",
    args: [
      "-an",
      "-vf",
      "fps=24,scale=320:180",
      "-g",
      "1000",
      "-crf",
      "36",
      "-auto-alt-ref",
      "1",
      "-lag-in-frames",
      "16",
      "-force_key_frames",
      keysAt([0, 37, 61, 100]),
    ],
  },
  {
    // 50 fps with one long GOP and Opus audio. The 30 fps corpus would repeat pictures at 50 fps,
    // so this one is FFmpeg's testsrc2 pattern, which changes every frame, with a sine tone.
    name: "vp9-50-long.webm",
    input: [
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x180:rate=50:duration=6",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=48000:duration=6",
    ],
    args: [
      "-g",
      "150",
      "-keyint_min",
      "150",
      "-crf",
      "40",
      "-auto-alt-ref",
      "0",
      "-lag-in-frames",
      "0",
      "-c:a",
      "libopus",
      "-b:a",
      "48k",
    ],
  },
];
for (const fixture of HOLDOUT)
  write("smart-holdout/" + fixture.name, (out) =>
    ffmpeg([...(fixture.input ?? ["-i", corpus]), ...VP9, ...fixture.args, ...BITEXACT, out]),
  );
