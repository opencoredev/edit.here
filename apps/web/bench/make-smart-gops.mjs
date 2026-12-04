#!/usr/bin/env node
/**
 * Writes the GOP maps the smart-render scorer plans over: for each frame fixture, its video codec,
 * frame count, keyframes, and the presentation index of every packet in decode order (B-frames
 * put it out of order). Read with ffprobe, so the maps are the files' own, not a model of them.
 *
 *   node apps/web/bench/make-smart-gops.mjs
 */
import { execFileSync } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname);
const out = path.resolve(here, "../../../packages/core/test/bench/smart-render.gops.json");
const dirs = ["frames", "frames-ext", "smart-holdout"];

function gopMap(file) {
  const probe = (entries) =>
    JSON.parse(
      execFileSync(
        "ffprobe",
        ["-v", "error", "-select_streams", "v:0", "-show_entries", entries, "-of", "json", file],
        { encoding: "utf8" },
      ),
    );
  const codec = probe("stream=codec_name").streams[0].codec_name;
  const packets = probe("packet=pts,flags").packets.map((p, decode) => ({
    pts: Number(p.pts),
    key: p.flags.startsWith("K"),
    decode,
  }));
  const order = packets.toSorted((a, b) => a.pts - b.pts || a.decode - b.decode);
  const index = new Map(order.map((p, i) => [p.decode, i]));
  return {
    codec,
    frames: packets.length,
    keyframes: order.flatMap((p, i) => (p.key ? [i] : [])),
    decode: packets.map((p) => index.get(p.decode)),
  };
}

const maps = {};
for (const dir of dirs) {
  for (const name of readdirSync(path.join(here, "fixtures", dir)).toSorted()) {
    if (!/\.(mp4|webm)$/.test(name)) continue;
    maps[dir + "/" + name] = gopMap(path.join(here, "fixtures", dir, name));
  }
}
writeFileSync(out, JSON.stringify(maps) + "\n");
console.warn(
  Object.entries(maps)
    .map(([k, v]) => k + " " + v.codec + " " + v.frames + " keys " + v.keyframes.length)
    .join("\n"),
);
