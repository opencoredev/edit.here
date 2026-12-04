#!/usr/bin/env node
/**
 * Builds the big-media bench's fixtures (bench/big-media.mjs) into the git-ignored
 * bench/fixtures/generated/big/: phone-sized photos and a 4K60 clip, too large to commit. The
 * bench checks each file's sha256 against its frozen list, so rebuild them with this script and
 * the same ffmpeg (8.0.1) rather than by hand.
 *
 *   node apps/web/bench/make-big-fixtures.mjs [--set main|holdout|all]   (needs ffmpeg on PATH)
 *
 * Photos are ffmpeg's testsrc2 pattern under per-pixel noise, so they compress like a photo (a
 * 48 MP one is about 20 MB), saved as baseline JPEG at quality 3. A phone stores a portrait photo
 * as a landscape sensor image with EXIF orientation 6 (or 8), which the browser turns upright on
 * decode; the fixtures marked so carry exactly that one EXIF tag.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseFixtureArgs } from "./fixture-args.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
export const BIG_FIXTURE_DIR = path.join(here, "fixtures", "generated", "big");

/** Every fixture: how ffmpeg draws it, and the EXIF orientation written into a JPEG, if any. */
export const BIG_FIXTURES = {
  // Main set
  "p12.jpg": { set: "main", kind: "photo", width: 4000, height: 3000, seed: 12 },
  "p24.jpg": { set: "main", kind: "photo", width: 5664, height: 4248, seed: 24 },
  "p48.jpg": { set: "main", kind: "photo", width: 8064, height: 6048, seed: 48, orientation: 6 },
  "p100.jpg": { set: "main", kind: "photo", width: 11552, height: 8664, seed: 100 },
  "v4k60.mp4": { set: "main", kind: "video", width: 3840, height: 2160, fps: 60, seconds: 3 },
  // Holdout set: other sizes, shapes and orientations
  "h64.jpg": {
    set: "holdout",
    kind: "photo",
    width: 10672,
    height: 6000,
    seed: 64,
    orientation: 8,
  },
  "htall.png": { set: "holdout", kind: "screen", width: 1290, height: 26000 },
  "hv4k60p.mp4": { set: "holdout", kind: "video", width: 2160, height: 3840, fps: 60, seconds: 2 },
};

function ffmpeg(args) {
  execFileSync("ffmpeg", ["-v", "error", "-y", ...args], {
    stdio: ["ignore", "inherit", "inherit"],
  });
}

/** An APP1 segment holding only EXIF Orientation, inserted right after the JPEG's SOI. */
function withOrientation(jpeg, orientation) {
  const tiff = Buffer.from([
    0x4d,
    0x4d,
    0x00,
    0x2a,
    0x00,
    0x00,
    0x00,
    0x08, // big-endian TIFF header, IFD0 at 8
    0x00,
    0x01, // one entry
    0x01,
    0x12,
    0x00,
    0x03,
    0x00,
    0x00,
    0x00,
    0x01,
    orientation >> 8,
    orientation & 0xff,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00, // no next IFD
  ]);
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(body.length + 2);
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error("not a JPEG");
  return Buffer.concat([
    jpeg.subarray(0, 2),
    Buffer.from([0xff, 0xe1]),
    length,
    body,
    jpeg.subarray(2),
  ]);
}

function make(name, spec) {
  const file = path.join(BIG_FIXTURE_DIR, name);
  const part = file + ".part" + path.extname(name);
  const size = spec.width + "x" + spec.height;
  switch (spec.kind) {
    case "photo":
      ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=" +
          size +
          ":r=1:d=1,noise=alls=14:allf=u:all_seed=" +
          spec.seed +
          ",format=yuvj420p",
        "-frames:v",
        "1",
        "-q:v",
        "3",
        "-fflags",
        "+bitexact",
        "-flags",
        "+bitexact",
        "-map_metadata",
        "-1",
        part,
      ]);
      if (spec.orientation !== undefined)
        writeFileSync(part, withOrientation(readFileSync(part), spec.orientation));
      break;
    case "screen":
      ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=" + size + ":r=1:d=1,format=rgb24",
        "-frames:v",
        "1",
        "-fflags",
        "+bitexact",
        "-flags",
        "+bitexact",
        "-map_metadata",
        "-1",
        part,
      ]);
      break;
    case "video":
      ffmpeg([
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=" + size + ":r=" + spec.fps + ":d=" + spec.seconds,
        "-f",
        "lavfi",
        "-i",
        "sine=f=440:d=" + spec.seconds,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "26",
        "-pix_fmt",
        "yuv420p",
        "-g",
        String(spec.fps),
        "-threads",
        "8",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "+faststart",
        "-map_metadata",
        "-1",
        "-fflags",
        "+bitexact",
        "-flags:v",
        "+bitexact",
        "-flags:a",
        "+bitexact",
        part,
      ]);
      break;
    default:
      throw new Error("unknown kind " + spec.kind);
  }
  renameSync(part, file);
}

if (import.meta.url === "file://" + process.argv[1]) {
  const parsed = parseFixtureArgs(process.argv.slice(2));
  if (parsed.kind === "invalid") {
    console.error(parsed.message);
    process.exit(2);
  }
  mkdirSync(BIG_FIXTURE_DIR, { recursive: true });
  for (const [name, spec] of Object.entries(BIG_FIXTURES)) {
    if (parsed.set !== "all" && spec.set !== parsed.set) continue;
    const started = Date.now();
    make(name, spec);
    console.warn(name + "  " + ((Date.now() - started) / 1000).toFixed(1) + " s");
  }
  if (!existsSync(BIG_FIXTURE_DIR)) process.exit(1);
}
