#!/usr/bin/env node
/**
 * Builds the scorer-extension fixtures in bench/fixtures/frames-ext/ from the frozen corpus
 * (fixtures/frames/h264-30.mp4: barcoded frames, a 30 ms beep on every whole second). They cover
 * what the frozen cases never reach: packet-copy MP4 trims next to B-frames and tightly clustered
 * variable-rate frames, and audio that plays where there is no picture. It also writes
 * frames-ext/frames.json in the corpus table format plus "pictureEnd", where the last picture
 * ends ("end" is the end of the longer track). Run it only to change the extension. Name
 * fixtures to build only those and keep the other entries of frames.json as they are.
 *
 *   node apps/web/bench/make-frame-extension.mjs [name...]   (needs ffmpeg with libx264)
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname);
const source = path.join(here, "fixtures", "frames", "h264-30.mp4");
const out = path.join(here, "fixtures", "frames-ext");
mkdirSync(out, { recursive: true });
const scratch = mkdtempSync(path.join(tmpdir(), "frame-extension-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

const BITEXACT = ["-map_metadata", "-1", "-fflags", "+bitexact", "-flags:v", "+bitexact"];
const ffmpeg = (args) =>
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    maxBuffer: 64 * 1024 * 1024,
  });

/** The first second of the corpus file (barcodes 0-29), H.264 without B-frames, no audio. */
const firstSecond = path.join(scratch, "first-second.mp4");
ffmpeg([
  "-i",
  source,
  "-map",
  "0:v",
  "-frames:v",
  "30",
  "-c:v",
  "libx264",
  "-bf",
  "0",
  "-crf",
  "30",
  "-threads",
  "1",
  ...BITEXACT,
  firstSecond,
]);

const FIXTURES = [
  {
    // A fixed I B B P pattern, so the P frame after a cut is decoded before the B frames it ends.
    name: "h264-bframes.mp4",
    rate: "30",
    args: [
      "-i",
      source,
      "-map",
      "0:v",
      "-map",
      "0:a",
      "-c:v",
      "libx264",
      "-x264-params",
      "bframes=2:b-adapt=0:b-pyramid=none:scenecut=0",
      "-g",
      "120",
      "-crf",
      "30",
      "-c:a",
      "copy",
      "-threads",
      "1",
    ],
  },
  {
    // Keyframe 30 at 1.000000 s and frame 31 56 microseconds later, on 1/90000 s timestamps.
    name: "h264-dense.mp4",
    rate: "30",
    args: [
      "-i",
      source,
      "-map",
      "0:v",
      "-map",
      "0:a",
      "-vf",
      "settb=1/90000,setpts=if(eq(N\\,31)\\,90005\\,N*3000)",
      "-enc_time_base",
      "1/90000",
      "-fps_mode",
      "passthrough",
      "-video_track_timescale",
      "90000",
      "-c:v",
      "libx264",
      "-g",
      "30",
      "-keyint_min",
      "30",
      "-sc_threshold",
      "0",
      "-bf",
      "0",
      "-crf",
      "30",
      "-c:a",
      "copy",
      "-threads",
      "1",
    ],
  },
  {
    // One second of picture under six seconds of sound: the audio plays on after the last frame.
    name: "h264-tail.mp4",
    rate: "30",
    args: ["-i", firstSecond, "-i", source, "-map", "0:v", "-map", "1:a", "-c", "copy"],
  },
  {
    // The same second of picture starting at 1 s, under six seconds of sound from 0 s.
    name: "h264-lead.mp4",
    rate: "30",
    args: [
      "-itsoffset",
      "1",
      "-i",
      firstSecond,
      "-i",
      source,
      "-map",
      "0:v",
      "-map",
      "1:a",
      "-c",
      "copy",
    ],
  },
  {
    // The frozen corpus's picture without its sound: the picture runs to the end of the file.
    name: "h264-picture.mp4",
    rate: "30",
    args: ["-i", source, "-map", "0:v", "-c", "copy"],
  },
];

const probe = (file, stream, entries) =>
  JSON.parse(
    execFileSync(
      "ffprobe",
      ["-v", "error", "-select_streams", stream, "-show_entries", entries, "-of", "json", file],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    ),
  );

const only = process.argv.slice(2);
const table =
  only.length === 0 ? {} : JSON.parse(readFileSync(path.join(out, "frames.json"), "utf8"));
for (const f of FIXTURES.filter((x) => only.length === 0 || only.includes(x.name))) {
  const file = path.join(out, f.name);
  ffmpeg([...f.args, ...BITEXACT, file]);
  const frames = probe(
    file,
    "v:0",
    "frame=best_effort_timestamp_time,duration_time,key_frame",
  ).frames;
  const times = frames.map((x) => Number(x.best_effort_timestamp_time));
  const pictureEnd = Number((times.at(-1) + Number(frames.at(-1).duration_time)).toFixed(6));
  const audio = probe(file, "a:0", "frame=best_effort_timestamp_time,duration_time").frames ?? [];
  const last = audio.at(-1);
  const audioEnd =
    last === undefined
      ? 0
      : Number((Number(last.best_effort_timestamp_time) + Number(last.duration_time)).toFixed(6));
  table[f.name] = {
    sha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
    rate: f.rate,
    frames: times.length,
    end: Math.max(pictureEnd, audioEnd),
    pictureEnd,
    keyframes: frames.flatMap((x, i) => (x.key_frame === 1 ? [i] : [])),
    times,
  };
  console.warn(
    f.name +
      ": " +
      times.length +
      " frames, " +
      times[0] +
      " .. " +
      times.at(-1) +
      " s, picture ends " +
      pictureEnd +
      " s, audio " +
      audioEnd +
      " s",
  );
}
writeFileSync(path.join(out, "frames.json"), JSON.stringify(table, null, 1) + "\n");
