#!/usr/bin/env node
/**
 * Writes apps/web/bench/fixtures/leaks: the container and image kinds the other fixture sets
 * lack (Matroska, M4V, an MP4 with no audio, BMP). Deterministic ffmpeg lavfi sources; the leak
 * bench freezes the sha256 of what is committed, so rerun this only to change the corpus.
 *
 *   node apps/web/bench/make-leak-fixtures.mjs
 */
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";

const out = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures", "leaks");
mkdirSync(out, { recursive: true });
const video = ["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=2"];
const audio = ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=2"];
const x264 = [
  "-c:v",
  "libx264",
  "-preset",
  "ultrafast",
  "-threads",
  "1",
  "-g",
  "24",
  "-pix_fmt",
  "yuv420p",
  "-bitexact",
  "-map_metadata",
  "-1",
  "-fflags",
  "+bitexact",
  "-flags:v",
  "+bitexact",
];
const aac = ["-c:a", "aac", "-b:a", "64k", "-flags:a", "+bitexact"];
const run = (args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args], { stdio: "inherit" });

run([...video, ...audio, ...x264, ...aac, path.join(out, "clip.mkv")]);
run([...video, ...audio, ...x264, ...aac, "-f", "mp4", path.join(out, "clip.m4v")]);
run([...video, ...x264, "-an", path.join(out, "silent.mp4")]);
run([
  "-f",
  "lavfi",
  "-i",
  "testsrc2=size=400x300",
  "-frames:v",
  "1",
  "-bitexact",
  path.join(out, "pattern.bmp"),
]);
