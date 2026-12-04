#!/usr/bin/env node
/**
 * Visual parity for the accessibility climb: compares the screenshots two axe-matrix runs wrote.
 *
 *   node apps/web/bench/axe-parity.mjs <baseline-out> <candidate-out> [--allow <regex>] [--holdout]
 *
 * Each argument is a directory that `axe-matrix.mjs --out` wrote. Both must hold exactly one shot
 * per state of the frozen list (the holdout list with --holdout), or the check exits 2 with
 * PARITY 999. For every state, a pixel counts as changed when any channel moves by more than
 * TOLERANCE (out of 255). A state passes when at most BUDGET of its pixels changed.
 *
 * Budget: 0.05% of the frame, 147 px at 320x568 and 648 px at 1440x900. Accessibility fixes that
 * only rename, relabel or retag elements change no pixels, so anything above anti-aliasing noise is
 * a visible change. A two-run baseline showed the noise floor; see the PR for the numbers. A state
 * whose change is intentional (a contrast fix) is named with --allow and shown before and after in
 * the PR.
 *
 * Prints PARITY <states over budget> and exits 1 when that is not 0.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";

const TOLERANCE = 16;
const BUDGET = 0.0005;

/** Decodes the 8-bit, non-interlaced RGB or RGBA PNGs Chromium writes. */
function decodePng(file) {
  const buf = readFileSync(file);
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat = [];
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      const depth = data[8];
      const color = data[9];
      if (depth !== 8 || data[12] !== 0 || (color !== 2 && color !== 6))
        throw new Error(file + ": unsupported PNG (depth " + depth + ", color " + color + ")");
      channels = color === 6 ? 4 : 3;
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    offset += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? line[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      line[x] = (line[x] + add) & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      out[o] = line[x * channels];
      out[o + 1] = line[x * channels + 1];
      out[o + 2] = line[x * channels + 2];
      out[o + 3] = channels === 4 ? line[x * channels + 3] : 255;
    }
    prev = line;
  }
  return { width, height, data: out };
}

function changedPixels(a, b) {
  if (a.width !== b.width || a.height !== b.height) return a.width * a.height;
  let changed = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    if (
      Math.abs(a.data[i] - b.data[i]) > TOLERANCE ||
      Math.abs(a.data[i + 1] - b.data[i + 1]) > TOLERANCE ||
      Math.abs(a.data[i + 2] - b.data[i + 2]) > TOLERANCE
    )
      changed++;
  }
  return changed;
}

const [baseDir, candDir] = process.argv
  .slice(2)
  .filter((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--allow");
if (!baseDir || !candDir) {
  console.error("usage: axe-parity.mjs <baseline-out> <candidate-out> [--allow <regex>]");
  process.exit(2);
}
const allowAt = process.argv.indexOf("--allow");
const allow = allowAt === -1 ? null : new RegExp(process.argv[allowAt + 1]);
const shots = (dir) => path.join(path.resolve(dir), "shots");
const frozen = JSON.parse(
  readFileSync(new URL("./axe-matrix.frozen.json", import.meta.url), "utf8"),
);
const expected = (process.argv.includes("--holdout") ? frozen.holdout : frozen.states).toSorted();
for (const dir of [baseDir, candDir]) {
  const found = existsSync(shots(dir))
    ? readdirSync(shots(dir))
        .filter((f) => f.endsWith(".png"))
        .map((f) => f.slice(0, -4))
        .toSorted()
    : [];
  if (JSON.stringify(found) === JSON.stringify(expected)) continue;
  const missing = expected.filter((k) => !found.includes(k));
  const extra = found.filter((k) => !expected.includes(k));
  console.warn(dir + ": " + missing.length + " shots missing, " + extra.length + " unexpected");
  process.stdout.write("PARITY 999 (INCOMPLETE)\n");
  process.exit(2);
}
const names = expected.map((key) => key + ".png");
let over = 0;
let worst = 0;
for (const name of names) {
  const key = name.slice(0, -4);
  const candFile = path.join(shots(candDir), name);
  if (!existsSync(candFile)) {
    over++;
    console.warn("MISSING  " + key);
    continue;
  }
  const a = decodePng(path.join(shots(baseDir), name));
  const b = decodePng(candFile);
  const changed = changedPixels(a, b);
  const share = changed / (a.width * a.height);
  const allowed = allow !== null && allow.test(key);
  if (!allowed) worst = Math.max(worst, share);
  if (changed === 0) continue;
  const fails = share > BUDGET && !allowed;
  if (fails) over++;
  console.warn(
    (fails ? "OVER     " : allowed ? "ALLOWED  " : "ok       ") +
      key +
      "  " +
      changed +
      " px (" +
      (share * 100).toFixed(3) +
      "%)",
  );
}
console.warn(
  names.length +
    " states compared, worst " +
    (worst * 100).toFixed(3) +
    "% of " +
    (BUDGET * 100).toFixed(2) +
    "% budget",
);
process.stdout.write("PARITY " + over + "\n");
process.exit(over === 0 ? 0 : 1);
