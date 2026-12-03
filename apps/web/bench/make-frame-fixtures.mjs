#!/usr/bin/env node
/**
 * Builds the frame-accuracy fixtures in bench/fixtures/frames/: short videos whose every frame
 * carries its own index as a barcode, with a 30 ms 1 kHz beep starting exactly on every whole
 * second of the audio. It also writes frames.json: each file's SHA-256 and the presentation time
 * of every frame and which frames are keyframes, read back with ffprobe. The bench trusts only that table, so a fixture that
 * changes without a new table fails. Run it only to change the corpus.
 *
 *   node apps/web/bench/make-frame-fixtures.mjs   (needs ffmpeg with libx264, libvpx and libaom)
 *   node apps/web/bench/make-frame-fixtures.mjs --holdout <dir>
 *
 * --holdout writes a different set of files (other rates, a VP9 variable-rate file) to <dir>,
 * for frame-accuracy.mjs --fixtures <dir>: cases a fix was never tuned on.
 *
 * The barcode is a 112 x 112 block at the center of a 640 x 360 frame (so a centered square crop
 * keeps it): an 8 px mid-gray border around a 4 x 4 grid of 24 px cells, row-major. Cells 0-11
 * hold bits 0-11 of the frame index (white = 1), cells 12-15 hold (index * 7 + 3) mod 16, so a
 * misread fails the check instead of passing as another frame.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname);
const holdoutArg = process.argv.indexOf("--holdout");
const holdout = holdoutArg >= 0;
const out = holdout
  ? path.resolve(process.argv[holdoutArg + 1] ?? ".")
  : path.join(here, "fixtures", "frames");
mkdirSync(out, { recursive: true });

const SECONDS = 6;
const BLOCK = 112;

/** geq expression for the barcode block of frame N. */
const BARCODE =
  "if(gte(X,8)*lt(X,104)*gte(Y,8)*lt(Y,104)," +
  "16+219*if(lt(floor((X-8)/24)+4*floor((Y-8)/24),12)," +
  "mod(floor(N/pow(2,floor((X-8)/24)+4*floor((Y-8)/24))),2)," +
  "mod(floor(mod(N*7+3,16)/pow(2,floor((X-8)/24)+4*floor((Y-8)/24)-12)),2))," +
  "128)";

const BEEP = "aevalsrc=0.8*sin(2*PI*1000*(t-floor(t)))*lt(t-floor(t)\\,0.03):s=48000:c=mono";

/**
 * Each fixture: the rate frames are drawn at, an optional setpts expression that retimes them
 * (variable frame rate), and the encoder arguments. GOP sizes are odd on purpose and every H.264
 * file has B-frames, so presentation order differs from decode order.
 */
const FIXTURES = [
  {
    name: "h264-30.mp4",
    rate: "30",
    video: ["-c:v", "libx264", "-g", "30", "-bf", "2", "-crf", "30"],
    audio: ["-c:a", "aac", "-b:a", "64k"],
  },
  {
    name: "h264-2997.mp4",
    rate: "30000/1001",
    video: ["-c:v", "libx264", "-g", "15", "-bf", "3", "-crf", "30"],
    audio: ["-c:a", "aac", "-b:a", "64k"],
  },
  {
    name: "h264-23976.mp4",
    rate: "24000/1001",
    video: ["-c:v", "libx264", "-g", "13", "-bf", "2", "-crf", "30"],
    audio: ["-c:a", "aac", "-b:a", "64k"],
  },
  {
    name: "h264-5994.mp4",
    rate: "60000/1001",
    video: ["-c:v", "libx264", "-g", "60", "-bf", "2", "-crf", "30"],
    audio: ["-c:a", "aac", "-b:a", "64k"],
  },
  {
    // A phone that drops from 30 to 20 fps for two seconds in low light, then recovers.
    name: "h264-vfr.mp4",
    rate: "30",
    frames: 160,
    setpts: "if(lt(N,60),N/30,if(lt(N,100),2+(N-60)/20,4+(N-100)/30))/TB",
    video: [
      "-c:v",
      "libx264",
      "-g",
      "30",
      "-bf",
      "2",
      "-crf",
      "30",
      "-fps_mode",
      "passthrough",
      "-video_track_timescale",
      "90000",
    ],
    audio: ["-c:a", "aac", "-b:a", "64k"],
  },
  {
    name: "vp9-25.webm",
    rate: "25",
    video: [
      "-c:v",
      "libvpx-vp9",
      "-g",
      "25",
      "-b:v",
      "400k",
      "-deadline",
      "good",
      "-cpu-used",
      "4",
      "-row-mt",
      "0",
    ],
    audio: ["-c:a", "libopus", "-b:a", "64k"],
  },
  {
    name: "av1-60.webm",
    rate: "60",
    video: ["-c:v", "libaom-av1", "-g", "45", "-b:v", "400k", "-cpu-used", "8", "-row-mt", "0"],
    audio: ["-c:a", "libopus", "-b:a", "64k"],
  },
];

const HOLDOUT = [
  {
    name: "h264-50.mp4",
    rate: "50",
    video: ["-c:v", "libx264", "-g", "37", "-bf", "3", "-crf", "30"],
    audio: ["-c:a", "aac", "-b:a", "64k"],
  },
  {
    name: "vp9-2997.webm",
    rate: "30000/1001",
    video: [
      "-c:v",
      "libvpx-vp9",
      "-g",
      "20",
      "-b:v",
      "400k",
      "-deadline",
      "good",
      "-cpu-used",
      "4",
      "-row-mt",
      "0",
    ],
    audio: ["-c:a", "libopus", "-b:a", "64k"],
  },
  {
    // 25 fps that drops to 15 fps between 1.6 s and 3.6 s; WebM stores times in whole milliseconds.
    name: "vp9-vfr.webm",
    rate: "25",
    frames: 130,
    setpts: "if(lt(N,40),N/25,if(lt(N,70),1.6+(N-40)/15,3.6+(N-70)/25))/TB",
    video: [
      "-c:v",
      "libvpx-vp9",
      "-g",
      "25",
      "-b:v",
      "400k",
      "-deadline",
      "good",
      "-cpu-used",
      "4",
      "-row-mt",
      "0",
      "-fps_mode",
      "passthrough",
    ],
    audio: ["-c:a", "libopus", "-b:a", "64k"],
  },
];

function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

const table = {};
for (const f of holdout ? HOLDOUT : FIXTURES) {
  const file = path.join(out, f.name);
  const frames = f.frames ?? null;
  const video =
    "testsrc2=size=640x360:rate=" +
    f.rate +
    (frames === null ? ":duration=" + SECONDS : "") +
    ",format=yuv420p[bg];" +
    "color=c=gray:size=" +
    BLOCK +
    "x" +
    BLOCK +
    ":rate=" +
    f.rate +
    (frames === null ? ":duration=" + SECONDS : "") +
    ",format=gray,geq=lum='" +
    BARCODE +
    "'[code];" +
    "[bg][code]overlay=(W-w)/2:(H-h)/2:shortest=1,format=yuv420p" +
    (frames === null ? "" : ",trim=end_frame=" + frames) +
    (f.setpts === undefined ? "" : ",setpts='" + f.setpts + "'") +
    "[v]";
  run("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    BEEP,
    "-filter_complex",
    video,
    "-map",
    "[v]",
    "-map",
    "0:a",
    "-t",
    String(SECONDS),
    "-threads",
    "1",
    ...f.video,
    ...f.audio,
    "-map_metadata",
    "-1",
    "-fflags",
    "+bitexact",
    "-flags:v",
    "+bitexact",
    file,
  ]);
  const probe = JSON.parse(
    run("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "frame=best_effort_timestamp_time,duration_time,key_frame",
      "-of",
      "json",
      file,
    ]),
  );
  const times = probe.frames.map((x) => Number(x.best_effort_timestamp_time));
  const last = probe.frames.at(-1);
  table[f.name] = {
    sha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
    rate: f.rate,
    frames: times.length,
    end: Number((times.at(-1) + Number(last.duration_time)).toFixed(6)),
    keyframes: probe.frames.flatMap((x, i) => (x.key_frame === 1 ? [i] : [])),
    times,
  };
  console.warn(
    f.name + ": " + times.length + " frames, " + times[0] + " .. " + times.at(-1) + " s",
  );
}
writeFileSync(path.join(out, "frames.json"), JSON.stringify(table, null, 1) + "\n");
