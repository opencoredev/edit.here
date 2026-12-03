#!/usr/bin/env node
/**
 * WYSIWYG bench: at 100% zoom and a device pixel ratio of 1, the image stage shows exactly the
 * pixels the PNG export writes, for every image tool, at rest and after each gesture.
 *
 *   node apps/web/bench/wysiwyg.mjs [--only <regex>] [--no-holdout | --holdout-only] [--jobs <n>]
 *                                   [--dist <dir>] [--json out.json] [--artifacts <dir>]
 *                                   [--write-frozen]
 *
 * A pinned headless Chromium drives the real UI over the DevTools protocol. Each case gets its
 * own browser context. The bench writes the case's document straight into the app's IndexedDB
 * (the same records a save writes), loads the app so it reopens the project, zooms to 100%
 * (Mod+1) and then, at each checkpoint:
 *
 *   1. screenshots the page with the stage overlays (handles, outlines) hidden through their
 *      data-stage-overlay attribute, twice: with what shows through transparent pixels (the
 *      checkerboard and the dot grid behind the canvas) painted black, then white;
 *   2. exports a PNG (Mod+E) and decodes it;
 *   3. finds the export's place on the screenshot (the stage element of the output's size, then
 *      the best whole-pixel offset within 2 px) and counts the pixels that differ.
 *
 * The first checkpoint is the reopened document at rest; each gesture (real pointer and key
 * input) adds one. A gesture whose export equals the previous one did nothing, which fails.
 *
 * Tolerance, fixed before any fix was tried: a pixel differs when any RGB channel of the
 * screenshot is more than 2/255 away from the export composited over the same background.
 * So DIFF 0 means aligned, toleranced screenshot parity over the export-sized area found in
 * step 3, not byte equality, and it says nothing about pixels outside that area. Gestures are
 * placed on the editable image's canvas; their result is checked against the stage and against
 * the previous checkpoint, not against a frozen expectation. That
 * absorbs one 8-bit rounding in premultiplied-alpha compositing and nothing else. Text gets no
 * extra allowance: stage and export rasterize it with the same canvas code, font file and
 * pixel size, so a text difference is a real mismatch (another scale, a subpixel offset, a
 * fallback font).
 *
 * The export is the reference and must not move: each case's export at rest is fingerprinted in
 * wysiwyg.frozen.json (decoded pixels, exact), and a changed one costs EXPORT_PENALTY.
 *
 * Score: DIFF <n>, the differing pixels summed over every checkpoint of the main cases, plus
 * the penalties (lower is better). FAILING <n> counts main cases with any difference or
 * penalty; HOLDOUT <passed>/<total> reports the holdout, which is not in the score. A case not
 * run (--only), a case that errors, a changed fixture, case list or browser all make the bench
 * print the worst score and exit 2. --holdout-only runs the holdout alone and prints its own
 * DIFF, for a climb's holdout check.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { resolveServedPath, servedFileInside } from "./serve-path.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const webRoot = path.resolve(here, "..");
const frozenFile = path.join(here, "wysiwyg.frozen.json");

const PINNED_BUILD = "chromium_headless_shell-1255";
const LOAD_MS = 30_000;
const EXPORT_MS = 60_000;
const CASE_TIMEOUT_MS = 240_000;
const TOTAL_TIMEOUT_MS = 60 * 60_000;
const TOLERANCE = 2;
const SEARCH = 2;
const MISSING_PENALTY = 10_000_000;
const EXPORT_PENALTY = 1_000_000;
const NO_EFFECT_PENALTY = 1_000_000;

// ---------------------------------------------------------------------------
// PNG

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** RGBA (8-bit) to PNG bytes. */
function encodePng({ width, height, data }) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    Buffer.from(data.buffer, data.byteOffset + y * width * 4, width * 4).copy(
      raw,
      y * (width * 4 + 1) + 1,
    );
  }
  const chunk = (type, body) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    const tb = Buffer.concat([Buffer.from(type, "latin1"), body]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(tb));
    return Buffer.concat([len, tb, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 6 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** PNG bytes (8-bit gray, RGB, gray+alpha or RGBA, not interlaced) to RGBA. */
function decodePng(buf) {
  let pos = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("latin1", pos + 4, pos + 8);
    const body = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      colorType = body[9];
      if (body[8] !== 8 || body[12] !== 0) throw new Error("unsupported PNG (depth/interlace)");
    } else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  if (channels === undefined) throw new Error("unsupported PNG color type " + colorType);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const px = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = y * stride;
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? px[out + i - channels] : 0;
      const b = y > 0 ? px[out - stride + i] : 0;
      const c = y > 0 && i >= channels ? px[out - stride + i - channels] : 0;
      let v = line[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      px[out + i] = v & 0xff;
    }
  }
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const s = i * channels;
    const d = i * 4;
    if (channels <= 2) {
      data[d] = data[d + 1] = data[d + 2] = px[s];
      data[d + 3] = channels === 2 ? px[s + 1] : 255;
    } else {
      data[d] = px[s];
      data[d + 1] = px[s + 1];
      data[d + 2] = px[s + 2];
      data[d + 3] = channels === 4 ? px[s + 3] : 255;
    }
  }
  return { width, height, data };
}

const pixelHash = (img) =>
  createHash("sha256")
    .update(img.width + "x" + img.height + ":")
    .update(img.data)
    .digest("hex")
    .slice(0, 24);

// ---------------------------------------------------------------------------
// Fixtures, generated: integer arithmetic only, so every Node draws the same pixels.

const hash2 = (x, y, seed) => {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
};

/** A photo-like test card: gradients, noise, hard and soft edges, 1 px lines, fine checks. */
function testCard(width, height, seed, withAlpha) {
  const data = new Uint8Array(width * height * 4);
  const cx = Math.floor(width * 0.68);
  const cy = Math.floor(height * 0.42);
  const rad = Math.floor(Math.min(width, height) * 0.22);
  const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const n = (hash2(x, y, seed) & 31) - 16;
      let r = Math.floor((255 * x) / width);
      let g = Math.floor((255 * y) / height);
      let b = 96 + (((x >> 5) + (y >> 5)) & 1) * 64;
      const dx = x - cx;
      const dy = y - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 < rad * rad) {
        r = 250 - (r >> 2);
        g = 210 - (g >> 2);
        b = 40;
      }
      if (x * 10 < width * 3 && y * 20 > height * 11) {
        const on = ((x >> 1) + (y >> 1)) & 1;
        r = g = b = on ? 230 : 25;
      }
      if ((x + 2 * y) % 41 === 0) r = g = b = 255;
      if (x % 97 === 13 || y % 89 === 7) r = g = b = 10;
      if (y * 100 > height * 12 && y * 100 < height * 22 && x * 100 > width * 8 && x * 2 < width) {
        if ((hash2(x >> 3, y >> 3, seed + 7) & 3) === 0) r = g = b = 15;
      }
      data[i] = clamp(r + n);
      data[i + 1] = clamp(g + n);
      data[i + 2] = clamp(b + n);
      let a = 255;
      if (withAlpha) {
        if (x * 4 > width * 3) a = Math.floor((255 * 4 * (width - x)) / width);
        if (d2 < (rad >> 1) * (rad >> 1)) a = 0;
        if (y * 10 < height) a = 128;
      }
      data[i + 3] = a;
    }
  }
  return { width, height, data };
}

const FIXTURE_SPECS = {
  photo: () => testCard(640, 420, 1, false),
  odd: () => testCard(777, 513, 2, false),
  alpha: () => testCard(520, 360, 3, true),
  big: () => testCard(3000, 2000, 4, false),
  layer: () => testCard(160, 110, 5, false),
};
/** Decoded pixel hashes of the generated fixtures. */
const FIXTURE_HASHES = {
  photo: "cc48f1e0b35b463801516785",
  odd: "a2704d0c7619de164850e41e",
  alpha: "804a36e7e0fe38afd963b831",
  big: "80d24671b3e3a749bf6d2e1b",
  layer: "df25b2e7c6c21c599462272f",
};
const VIEWPORTS = {
  photo: { width: 1600, height: 1300 },
  odd: { width: 1700, height: 1400 },
  alpha: { width: 1600, height: 1300 },
  big: { width: 3600, height: 3700 },
};

// ---------------------------------------------------------------------------
// Documents

const FRAME_OFF = {
  enabled: false,
  preset: "dusk",
  customMode: "gradient",
  customColor: "#6366f1",
  customColorEnd: "#ec4899",
  customAngle: 135,
  padding: 38,
  radius: 10,
  shadow: true,
};
const frame = (over) => ({ ...FRAME_OFF, enabled: true, ...over });

const doc = (over = {}) => ({
  tool: "select",
  crop: { x: 0, y: 0, width: 1, height: 1 },
  rotation: 0,
  flipX: false,
  redactions: [],
  selectedRedactionId: null,
  redactionStyle: "pixelate",
  annotations: [],
  selectedAnnotationId: null,
  annotationStyle: { color: "#ff3b30", size: 0.005 },
  frame: FRAME_OFF,
  transparent: false,
  exportFormat: "image/png",
  ...over,
});

const pen = (id, points, color = "#ff3b30", size = 0.005, kind = "pen") => ({
  id,
  kind,
  color,
  size,
  points: points.map(([x, y]) => ({ x, y })),
});
const wave = (x0, y0, x1, y1, n = 24) =>
  Array.from({ length: n }, (_, i) => [
    x0 + ((x1 - x0) * i) / (n - 1),
    y0 + ((y1 - y0) * i) / (n - 1) + (i % 4 < 2 ? 0.02 : -0.02),
  ]);
const arrow = (id, from, to, color = "#007aff", size = 0.006) => ({
  id,
  kind: "arrow",
  color,
  size,
  from: { x: from[0], y: from[1] },
  to: { x: to[0], y: to[1] },
});
const rect = (id, x, y, width, height, color = "#34c759", size = 0.005) => ({
  id,
  kind: "rectangle",
  color,
  size,
  rect: { x, y, width, height },
});
const text = (id, x, y, value, color = "#ffffff", size = 0.006) => ({
  id,
  kind: "text",
  color,
  size,
  at: { x, y },
  text: value,
});
const box = (id, style, x, y, width, height, intensity = 0.5) => ({
  id,
  style,
  intensity,
  rect: { x, y, width, height },
});
const layer = (id, x, y, width, height, radius = 0, crop) => ({
  id,
  kind: "image",
  assetId: "asset-layer",
  rect: { x, y, width, height },
  naturalWidth: 160,
  naturalHeight: 110,
  radius,
  ...(crop === undefined ? {} : { crop }),
});

const DRAWINGS = [
  pen("p1", wave(0.1, 0.3, 0.6, 0.5)),
  arrow("a1", [0.65, 0.8], [0.85, 0.55]),
  rect("r1", 0.4, 0.6, 0.25, 0.2),
  text("t1", 0.12, 0.08, "Release notes v2"),
];

// Gestures: each is a list of actions; a checkpoint follows each gesture. Points are fractions
// of the stage canvas as it shows at the time.
const K = (name) => ["key", name];
const drag = (from, to) => ["drag", from, to];

const imageCase = (id, src, state, gestures = []) => ({ id, src, state, gestures });

const CASES = [
  imageCase("rest/plain", "photo", doc()),
  imageCase("rest/crop", "photo", doc({ crop: { x: 0.1, y: 0.15, width: 0.6, height: 0.55 } })),
  imageCase("rest/rotate-90", "photo", doc({ rotation: 90 })),
  imageCase("rest/rotate-180-flip", "photo", doc({ rotation: 180, flipX: true })),
  imageCase(
    "rest/rotate-270-crop",
    "photo",
    doc({ rotation: 270, crop: { x: 0.2, y: 0.05, width: 0.7, height: 0.8 } }),
  ),
  imageCase(
    "rest/pen",
    "photo",
    doc({
      annotations: [
        pen("p1", wave(0.1, 0.2, 0.8, 0.3)),
        pen("p2", wave(0.15, 0.7, 0.7, 0.85, 40), "#ffcc00", 0.012),
        pen("p3", [[0.5, 0.5]], "#007aff", 0.02),
      ],
    }),
  ),
  imageCase(
    "rest/highlighter",
    "photo",
    doc({
      annotations: [
        pen("h1", wave(0.1, 0.4, 0.9, 0.45), "#ffcc00", 0.005, "highlighter"),
        pen("h2", wave(0.2, 0.6, 0.6, 0.2), "#34c759", 0.008, "highlighter"),
      ],
    }),
  ),
  imageCase(
    "rest/arrow",
    "photo",
    doc({
      annotations: [
        arrow("a1", [0.1, 0.1], [0.6, 0.5]),
        arrow("a2", [0.9, 0.9], [0.55, 0.62], "#ff3b30", 0.012),
      ],
    }),
  ),
  imageCase(
    "rest/rectangle",
    "photo",
    doc({
      annotations: [
        rect("r1", 0.1, 0.1, 0.3, 0.25),
        rect("r2", 0.45, 0.4, 0.45, 0.5, "#af52de", 0.015),
      ],
    }),
  ),
  imageCase(
    "rest/text-small",
    "photo",
    doc({ annotations: [text("t1", 0.1, 0.1, "Quarterly report 2026", "#ffffff", 0.004)] }),
  ),
  imageCase(
    "rest/text-large",
    "photo",
    doc({
      annotations: [
        text(
          "t1",
          0.08,
          0.4,
          "Line one" + String.fromCharCode(10) + "Zweite Zeile ÄÖÜ",
          "#ff3b30",
          0.012,
        ),
      ],
    }),
  ),
  imageCase(
    "rest/text-rotated",
    "photo",
    doc({ rotation: 90, annotations: [text("t1", 0.3, 0.2, "Upright", "#000000", 0.008)] }),
  ),
  imageCase(
    "rest/blackout",
    "photo",
    doc({
      redactions: [
        box("b1", "blackout", 0.1, 0.1, 0.3, 0.12),
        box("b2", "blackout", 0.55, 0.6, 0.25, 0.3),
      ],
    }),
  ),
  imageCase(
    "rest/blur-light",
    "photo",
    doc({ redactions: [box("b1", "blur", 0.15, 0.2, 0.5, 0.4, 0.3)] }),
  ),
  imageCase(
    "rest/blur-strong",
    "photo",
    doc({ redactions: [box("b1", "blur", 0.4, 0.3, 0.5, 0.6, 0.9)] }),
  ),
  imageCase(
    "rest/pixelate",
    "photo",
    doc({ redactions: [box("b1", "pixelate", 0.05, 0.5, 0.6, 0.4, 0.5)] }),
  ),
  imageCase(
    "rest/pixelate-rotated",
    "photo",
    doc({ rotation: 90, redactions: [box("b1", "pixelate", 0.3, 0.1, 0.4, 0.5, 1)] }),
  ),
  imageCase(
    "rest/redactions-under-drawings",
    "photo",
    doc({
      redactions: [
        box("b1", "blur", 0.05, 0.05, 0.4, 0.4, 0.6),
        box("b2", "pixelate", 0.5, 0.5, 0.4, 0.4, 0.4),
        box("b3", "blackout", 0.6, 0.1, 0.2, 0.1),
      ],
      annotations: DRAWINGS,
    }),
  ),
  imageCase("rest/layer", "photo", doc({ annotations: [layer("l1", 0.1, 0.1, 0.25, 0.26)] })),
  imageCase(
    "rest/layer-radius-crop",
    "photo",
    doc({
      annotations: [
        layer("l1", 0.5, 0.4, 0.35, 0.3, 12, { x: 0.1, y: 0.2, width: 0.7, height: 0.6 }),
      ],
    }),
  ),
  imageCase(
    "rest/layer-past-edge",
    "photo",
    doc({
      annotations: [layer("l1", 0.85, 0.6, 0.3, 0.3, 6), pen("p1", wave(0.6, 0.7, 1.05, 0.8))],
    }),
  ),
  imageCase("rest/frame-dusk", "photo", doc({ frame: frame({}) })),
  imageCase(
    "rest/frame-azure-noshadow",
    "photo",
    doc({ frame: frame({ preset: "azure", padding: 80, radius: 24, shadow: false }) }),
  ),
  imageCase(
    "rest/frame-midnight-square",
    "photo",
    doc({ frame: frame({ preset: "midnight", radius: 0 }) }),
  ),
  imageCase(
    "rest/frame-custom-solid",
    "photo",
    doc({ frame: frame({ preset: "custom", customMode: "solid", customColor: "#1e293b" }) }),
  ),
  imageCase(
    "rest/frame-custom-gradient",
    "photo",
    doc({ frame: frame({ preset: "custom", customAngle: 60, padding: 56 }) }),
  ),
  imageCase(
    "rest/frame-linen-layer-past-edge",
    "photo",
    doc({
      frame: frame({ preset: "linen" }),
      annotations: [layer("l1", -0.15, 0.7, 0.3, 0.35, 8)],
    }),
  ),
  imageCase(
    "rest/frame-mist-transparent",
    "photo",
    doc({ frame: frame({ preset: "mist", radius: 30 }), transparent: true }),
  ),
  imageCase("rest/alpha-plain", "alpha", doc()),
  imageCase("rest/alpha-frame-lagoon", "alpha", doc({ frame: frame({ preset: "lagoon" }) })),
  imageCase("rest/big-plain", "big", doc()),
  imageCase(
    "rest/big-pen-text",
    "big",
    doc({
      annotations: [
        pen("p1", wave(0.1, 0.3, 0.8, 0.5)),
        text("t1", 0.1, 0.08, "Full size", "#ffffff", 0.01),
      ],
    }),
  ),
  imageCase(
    "rest/big-blur-pixelate",
    "big",
    doc({
      redactions: [
        box("b1", "blur", 0.1, 0.1, 0.4, 0.4, 0.7),
        box("b2", "pixelate", 0.55, 0.5, 0.35, 0.4, 0.5),
      ],
    }),
  ),
  imageCase(
    "rest/big-frame-orchid",
    "big",
    doc({ frame: frame({ preset: "orchid", padding: 120, radius: 40 }) }),
  ),
  imageCase("gesture/pen-highlighter-undo", "photo", doc(), [
    [K("p"), drag([0.2, 0.3], [0.7, 0.45])],
    [K("h"), drag([0.15, 0.7], [0.8, 0.65])],
    [K("Mod+z")],
  ]),
  imageCase("gesture/rectangle-arrow", "photo", doc(), [
    [K("u"), drag([0.2, 0.2], [0.55, 0.6])],
    [K("a"), drag([0.85, 0.85], [0.5, 0.5])],
  ]),
  imageCase("gesture/text", "photo", doc(), [
    [K("x"), ["click", [0.2, 0.3]], ["type", "Shipped"], K("Enter")],
  ]),
  imageCase("gesture/redact-blur-move-second", "photo", doc({ redactionStyle: "blur" }), [
    [K("r"), drag([0.15, 0.2], [0.5, 0.55])],
    [drag([0.3, 0.35], [0.45, 0.5])],
    [K("v"), K("Escape"), K("r"), drag([0.6, 0.1], [0.9, 0.4])],
  ]),
  imageCase(
    "gesture/move-drawing-and-layer",
    "photo",
    doc({ annotations: [rect("r1", 0.1, 0.1, 0.3, 0.25), layer("l1", 0.55, 0.5, 0.25, 0.26)] }),
    [
      [K("v"), drag([0.1, 0.2], [0.3, 0.45])],
      [K("Escape"), drag([0.65, 0.6], [0.95, 0.7])],
    ],
  ),
  imageCase(
    "gesture/framed-pen-rotate-flip",
    "photo",
    doc({ frame: frame({ preset: "canopy" }) }),
    [[K("p"), drag([0.2, 0.5], [0.8, 0.4])], [K("Escape"), K("Shift+R")], [K("f")]],
  ),
  imageCase("gesture/big-pen-blur", "big", doc({ redactionStyle: "blur" }), [
    [K("p"), drag([0.2, 0.3], [0.7, 0.6])],
    [K("r"), drag([0.5, 0.1], [0.8, 0.4])],
  ]),
  imageCase(
    "gesture/crop-nudge",
    "photo",
    doc({ crop: { x: 0.1, y: 0.1, width: 0.7, height: 0.7 } }),
    [[K("c"), K("Shift+ArrowRight"), K("Shift+ArrowRight"), K("Shift+ArrowDown"), K("Enter")]],
  ),
  imageCase("gesture/frame-transparent", "photo", doc({ annotations: DRAWINGS }), [
    [K("b"), K("Escape")],
    [K("t")],
  ]),
];

const HOLDOUT = [
  imageCase(
    "holdout/alpha-text-pen",
    "alpha",
    doc({
      annotations: [
        text("t1", 0.1, 0.15, "Alpha", "#000000", 0.01),
        pen("p1", wave(0.1, 0.6, 0.9, 0.7)),
      ],
    }),
  ),
  imageCase(
    "holdout/odd-graphite-blur",
    "odd",
    doc({
      frame: frame({ preset: "graphite" }),
      redactions: [box("b1", "blur", 0.2, 0.2, 0.4, 0.3, 0.5)],
    }),
  ),
  imageCase(
    "holdout/big-rotate-canopy-layer",
    "big",
    doc({
      rotation: 90,
      frame: frame({ preset: "canopy", padding: 100 }),
      annotations: [layer("l1", 0.1, 0.6, 0.2, 0.15, 20)],
    }),
  ),
  imageCase(
    "holdout/odd-layer-top-left-solstice",
    "odd",
    doc({
      frame: frame({ preset: "solstice" }),
      annotations: [layer("l1", -0.1, -0.12, 0.3, 0.3, 4)],
    }),
  ),
  imageCase(
    "holdout/flip-text-highlighter-gradient",
    "photo",
    doc({
      rotation: 270,
      flipX: true,
      frame: frame({
        preset: "custom",
        customAngle: 200,
        customColor: "#0ea5e9",
        customColorEnd: "#f59e0b",
      }),
      annotations: [
        pen("h1", wave(0.1, 0.5, 0.9, 0.55), "#ff2d55", 0.006, "highlighter"),
        text("t1", 0.3, 0.3, "Flipped", "#ffffff", 0.007),
      ],
    }),
  ),
  imageCase("holdout/gesture-odd-arrow-rect-undo", "odd", doc(), [
    [K("a"), drag([0.1, 0.8], [0.6, 0.2])],
    [K("u"), drag([0.5, 0.5], [0.9, 0.9])],
    [K("Mod+z")],
  ]),
  imageCase("holdout/gesture-alpha-pen-blackout", "alpha", doc({ redactionStyle: "blackout" }), [
    [K("p"), drag([0.1, 0.5], [0.9, 0.3])],
    [K("r"), drag([0.2, 0.2], [0.5, 0.4])],
  ]),
  imageCase("holdout/gesture-big-text", "big", doc(), [
    [K("x"), ["click", [0.3, 0.4]], ["type", "Big text"], K("Enter")],
  ]),
];
const EXPECTED_CASES = 43;
const EXPECTED_HOLDOUT = 8;

const KEYS = {
  p: { key: "p", code: "KeyP", windowsVirtualKeyCode: 80, text: "p" },
  h: { key: "h", code: "KeyH", windowsVirtualKeyCode: 72, text: "h" },
  a: { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, text: "a" },
  u: { key: "u", code: "KeyU", windowsVirtualKeyCode: 85, text: "u" },
  x: { key: "x", code: "KeyX", windowsVirtualKeyCode: 88, text: "x" },
  r: { key: "r", code: "KeyR", windowsVirtualKeyCode: 82, text: "r" },
  c: { key: "c", code: "KeyC", windowsVirtualKeyCode: 67, text: "c" },
  b: { key: "b", code: "KeyB", windowsVirtualKeyCode: 66, text: "b" },
  t: { key: "t", code: "KeyT", windowsVirtualKeyCode: 84, text: "t" },
  f: { key: "f", code: "KeyF", windowsVirtualKeyCode: 70, text: "f" },
  v: { key: "v", code: "KeyV", windowsVirtualKeyCode: 86, text: "v" },
  "Shift+R": { key: "R", code: "KeyR", windowsVirtualKeyCode: 82, text: "R", modifiers: 8 },
  "Mod+z": { key: "z", code: "KeyZ", windowsVirtualKeyCode: 90, modifiers: 2 },
  "Mod+e": { key: "e", code: "KeyE", windowsVirtualKeyCode: 69, modifiers: 2 },
  "Mod+1": { key: "1", code: "Digit1", windowsVirtualKeyCode: 49, modifiers: 2 },
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: String.fromCharCode(13) },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  "Shift+ArrowRight": {
    key: "ArrowRight",
    code: "ArrowRight",
    windowsVirtualKeyCode: 39,
    modifiers: 8,
  },
  "Shift+ArrowDown": {
    key: "ArrowDown",
    code: "ArrowDown",
    windowsVirtualKeyCode: 40,
    modifiers: 8,
  },
};

// ---------------------------------------------------------------------------
// In-page helpers

/* eslint-disable */
function pageHelpers() {
  if (window.__wysiwyg) return;
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05;
  };
  const label = (el) =>
    (el.getAttribute("aria-label") || el.innerText || el.textContent || "")
      .trim()
      .replace(/\s+/g, " ");
  const loading = () =>
    [...document.querySelectorAll('[role=status], [aria-busy="true"]')]
      .filter(visible)
      .map(label)
      .filter((t) =>
        /…|\.\.\.|loading|decoding|reading|exporting|rendering|encoding|restoring/i.test(t),
      );
  const exportButton = () =>
    [...document.querySelectorAll("button")].find(
      (b) => visible(b) && /^Export\b/.test(label(b)) && label(b) !== "Export format",
    );
  // The editable image's canvas, which gestures are placed on. Other canvases (a frame painted
  // behind it) can be larger, so size alone would move a stroke relative to the image.
  const stage = () => {
    const image = [...document.querySelectorAll("canvas[role=img]")].find(visible);
    if (image) return image;
    let best = null;
    let area = 0;
    for (const el of document.querySelectorAll("canvas")) {
      if (!visible(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width * r.height > area) {
        area = r.width * r.height;
        best = el;
      }
    }
    return best;
  };
  const STYLE_ID = "__wysiwyg_capture";
  window.__wysiwyg = {
    ready: () => {
      const b = exportButton();
      return Boolean(b) && !b.disabled && loading().length === 0 && stage() !== null;
    },
    zoom: () => {
      const bar = document.querySelector('[role=toolbar][aria-label="Zoom"]');
      const m = bar && /(\d+)%/.exec(bar.textContent || "");
      return m ? Number(m[1]) : null;
    },
    stageRect: () => {
      const el = stage();
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    },
    outputRect: (width, height) => {
      for (let el = stage(); el && el !== document.body; el = el.parentElement) {
        const r = el.getBoundingClientRect();
        if (Math.abs(r.width - width) <= 1.5 && Math.abs(r.height - height) <= 1.5)
          return { x: r.x, y: r.y, width: r.width, height: r.height, found: true };
      }
      const r = stage().getBoundingClientRect();
      return {
        x: r.x + r.width / 2 - width / 2,
        y: r.y + r.height / 2 - height / 2,
        width,
        height,
        found: false,
      };
    },
    covered: (x, y, width, height) => {
      let root = stage();
      while (root.parentElement && root.parentElement.getBoundingClientRect().width <= width + 2)
        root = root.parentElement;
      const hits = [];
      for (let i = 0; i <= 8; i++)
        for (let j = 0; j <= 8; j++) {
          const px = x + 1 + ((width - 2) * i) / 8;
          const py = y + 1 + ((height - 2) * j) / 8;
          const el = document.elementFromPoint(px, py);
          if (el && !root.contains(el) && !el.contains(root))
            hits.push(label(el).slice(0, 40) || el.tagName);
        }
      return hits;
    },
    capture: (background) => {
      let style = document.getElementById(STYLE_ID);
      if (background === null) {
        if (style) style.remove();
        return true;
      }
      if (!style) {
        style = document.createElement("style");
        style.id = STYLE_ID;
        document.head.append(style);
      }
      style.textContent =
        "[data-stage-overlay]{visibility:hidden !important}" +
        ".checkerboard,.stage-grid{background:" +
        background +
        " !important}";
      return new Promise((r) =>
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => r(true), 50))),
      );
    },
  };
}

/** Writes one project into edit-here-db as a save would, and makes it the one to reopen. */
async function seedProject(record) {
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open("edit-here-db", 2);
    req.onupgradeneeded = () => {
      for (const name of ["projects", "blobs", "pointers"])
        if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const fetchBlob = async (name) => {
    const res = await fetch("/__fixture/" + name);
    if (!res.ok) throw new Error("fixture " + name + ": " + res.status);
    return new Blob([await res.arrayBuffer()], { type: "image/png" });
  };
  const file = await fetchBlob(record.src);
  const extras = [];
  for (const extra of record.extras) extras.push({ ...extra, blob: await fetchBlob(extra.src) });
  const tx = db.transaction(["projects", "blobs", "pointers"], "readwrite");
  const id = record.id;
  tx.objectStore("blobs").put(file, id + ":file");
  const extraTokens = {};
  for (const e of extras) {
    tx.objectStore("blobs").put(
      { id: e.id, name: e.name, type: "image/png", blob: e.blob },
      id + ":extra:" + e.id,
    );
    extraTokens[e.id] = "token-" + e.id;
  }
  tx.objectStore("projects").put(
    {
      id,
      meta: { id, name: record.name, mimeType: "image/png", size: file.size, kind: "image" },
      fileName: record.name,
      fileType: "image/png",
      state: record.state,
      extraFileIds: extras.map((e) => e.id),
      fileToken: "token-file",
      extraTokens,
      thumbnail: null,
      updatedAt: Date.now(),
      writeId: "seed",
    },
    id,
  );
  tx.objectStore("pointers").put(id, "active");
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
  db.close();
  return true;
}
/* eslint-enable */
const PAGE_HELPERS = "(" + pageHelpers.toString() + ")();";

// ---------------------------------------------------------------------------
// Plumbing

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i === -1 ? null : (process.argv[i + 1] ?? null);
};

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const file = path.join(
    homedir(),
    ".cache",
    "ms-playwright",
    PINNED_BUILD,
    "chrome-headless-shell-linux64",
    "chrome-headless-shell",
  );
  return existsSync(file) ? file : null;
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
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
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

const BLANK = "<!doctype html><meta charset=utf-8><title>blank</title>";
const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".json": "application/json",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".wasm": "application/wasm",
};

function staticServer(dist, fixtures) {
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/__blank")
      return res
        .writeHead(200, { "content-type": "text/html", "cache-control": "no-store" })
        .end(BLANK);
    if (url.pathname.startsWith("/__fixture/")) {
      const bytes = fixtures.get(url.pathname.slice("/__fixture/".length));
      if (bytes === undefined) return res.writeHead(404).end();
      return res
        .writeHead(200, { "content-type": "image/png", "cache-control": "no-store" })
        .end(bytes);
    }
    if (url.pathname === "/sw.js") return res.writeHead(404).end();
    let file = resolveServedPath(dist, url.pathname);
    if (file === null) return res.writeHead(403).end();
    if (existsSync(file) && statSync(file).isDirectory()) file = path.join(file, "index.html");
    if (!existsSync(file)) {
      if (path.extname(url.pathname) === "") file = path.join(dist, "index.html");
      else return res.writeHead(404).end();
    }
    if (!servedFileInside(dist, file)) return res.writeHead(403).end();
    res.writeHead(200, {
      "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
      "cache-control": "no-store",
    });
    res.end(readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

// ---------------------------------------------------------------------------
// Comparing

const over = (c, a, bg) => Math.round((c * a + bg * (255 - a)) / 255);

/** Differing pixels of exp placed at (ox, oy) on the screenshots, sampled every step. */
function countDiff(exp, shots, ox, oy, step, mask) {
  let n = 0;
  const { width, height, data } = exp;
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const i = (y * width + x) * 4;
      const a = data[i + 3];
      let bad = false;
      for (const shot of shots) {
        const sx = x + ox;
        const sy = y + oy;
        if (sx < 0 || sy < 0 || sx >= shot.img.width || sy >= shot.img.height) {
          bad = true;
          break;
        }
        const j = (sy * shot.img.width + sx) * 4;
        for (let c = 0; c < 3; c++) {
          if (Math.abs(shot.img.data[j + c] - over(data[i + c], a, shot.bg)) > TOLERANCE) {
            bad = true;
            break;
          }
        }
        if (bad) break;
      }
      if (bad) {
        n++;
        if (mask) mask[y * width + x] = 1;
      }
    }
  }
  return n;
}

function compare(exp, shots, guess) {
  let best = null;
  for (let dy = -SEARCH; dy <= SEARCH; dy++)
    for (let dx = -SEARCH; dx <= SEARCH; dx++) {
      const ox = Math.round(guess.x) + dx;
      const oy = Math.round(guess.y) + dy;
      const n = countDiff(exp, shots, ox, oy, 3, null);
      if (best === null || n < best.n) best = { n, ox, oy };
    }
  const mask = new Uint8Array(exp.width * exp.height);
  const diff = countDiff(exp, shots, best.ox, best.oy, 1, mask);
  return { diff, ox: best.ox, oy: best.oy, mask };
}

function writeArtifacts(dir, name, exp, shots, at, mask) {
  mkdirSync(dir, { recursive: true });
  const crop = (img) => {
    const data = new Uint8Array(exp.width * exp.height * 4);
    for (let y = 0; y < exp.height; y++)
      for (let x = 0; x < exp.width; x++) {
        const sx = x + at.ox;
        const sy = y + at.oy;
        if (sx < 0 || sy < 0 || sx >= img.width || sy >= img.height) continue;
        const j = (sy * img.width + sx) * 4;
        data.set(img.data.subarray(j, j + 4), (y * exp.width + x) * 4);
      }
    return { width: exp.width, height: exp.height, data };
  };
  const diff = new Uint8Array(exp.width * exp.height * 4);
  for (let i = 0; i < exp.width * exp.height; i++) {
    const g = (exp.data[i * 4] + exp.data[i * 4 + 1] + exp.data[i * 4 + 2]) / 12;
    diff[i * 4] = mask[i] ? 255 : g;
    diff[i * 4 + 1] = mask[i] ? 0 : g;
    diff[i * 4 + 2] = mask[i] ? 0 : g;
    diff[i * 4 + 3] = 255;
  }
  writeFileSync(path.join(dir, name + ".export.png"), encodePng(exp));
  writeFileSync(path.join(dir, name + ".stage.png"), encodePng(crop(shots[0].img)));
  writeFileSync(
    path.join(dir, name + ".diff.png"),
    encodePng({ width: exp.width, height: exp.height, data: diff }),
  );
}

// ---------------------------------------------------------------------------
// One case

async function runOne(env, c) {
  const { browser, origin, artifacts } = env;
  const viewport = VIEWPORTS[c.src];
  const cleanup = [];
  const downloads = [];
  const { browserContextId } = await browser.send("Target.createBrowserContext", {
    disposeOnDetach: true,
  });
  cleanup.push(() =>
    browser.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {}),
  );
  const downloadDir = mkdtempSync(path.join(env.scratch, "dl-"));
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
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  const off = browser.on((method, params) => {
    if (method === "Browser.downloadWillBegin" && params.frameId === targetId)
      downloads.push({ guid: params.guid, done: false });
    else if (method === "Browser.downloadProgress" && params.state === "completed") {
      const d = downloads.find((x) => x.guid === params.guid);
      if (d) d.done = true;
    }
  });
  cleanup.push(off);
  const send = (method, params = {}) => browser.send(method, params, sessionId);
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails)
      throw new Error(
        result.exceptionDetails.exception?.description ?? result.exceptionDetails.text,
      );
    return result.result.value;
  };
  const page = (call) => evaluate(PAGE_HELPERS + ";window.__wysiwyg." + call);
  const press = async (name) => {
    const { text: t, modifiers, ...rest } = KEYS[name];
    const m = modifiers ? { modifiers } : {};
    await send("Input.dispatchKeyEvent", {
      type: t ? "keyDown" : "rawKeyDown",
      ...rest,
      ...m,
      ...(t ? { text: t } : {}),
    });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...rest, ...m });
    await sleep(150);
  };
  const at = async (f) => {
    const r = await page("stageRect()");
    if (r === null) throw new Error("setup: no stage");
    return [r.x + r.width * f[0], r.y + r.height * f[1]];
  };
  const mouse = (type, x, y, extra = {}) =>
    send("Input.dispatchMouseEvent", {
      type,
      x,
      y,
      button: "left",
      clickCount: 1,
      pointerType: "mouse",
      ...extra,
    });
  const park = () =>
    send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: viewport.height - 2 });
  const act = async (action) => {
    const [kind, a, b] = action;
    if (kind === "key") return press(a);
    if (kind === "type") {
      await send("Input.insertText", { text: a });
      return sleep(200);
    }
    if (kind === "click") {
      const [x, y] = await at(a);
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await mouse("mousePressed", x, y, { buttons: 1 });
      await mouse("mouseReleased", x, y, { buttons: 0 });
      return sleep(400);
    }
    const [x0, y0] = await at(a);
    const [x1, y1] = await at(b);
    await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x0, y: y0 });
    await mouse("mousePressed", x0, y0, { buttons: 1 });
    for (let i = 1; i <= 12; i++) {
      await send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: x0 + ((x1 - x0) * i) / 12,
        y: y0 + ((y1 - y0) * i) / 12 + (i % 2) * 3,
        button: "left",
        buttons: 1,
      });
      await sleep(16);
    }
    await mouse("mouseReleased", x1, y1, { buttons: 0 });
    await park();
    return sleep(500);
  };
  const exportPng = async () => {
    const before = downloads.length;
    await press("Mod+e");
    const ok = await waitFor(
      () => downloads.length > before && downloads[downloads.length - 1].done,
      EXPORT_MS,
    );
    if (!ok) throw new Error("setup: export wrote nothing");
    await sleep(200);
    return decodePng(readFileSync(path.join(downloadDir, downloads[downloads.length - 1].guid)));
  };
  const settle = async () => {
    if (!(await waitFor(() => page("ready()"), LOAD_MS)))
      throw new Error("setup: editor not ready");
    await evaluate("document.fonts.ready.then(() => true)");
    await sleep(700);
    for (let i = 0; i < 3 && (await page("zoom()")) !== 100; i++) {
      await press("Mod+1");
      await sleep(500);
    }
    const zoom = await page("zoom()");
    if (zoom !== 100) throw new Error("setup: zoom reads " + zoom + "%, not 100%");
    await park();
    await sleep(300);
  };
  const shoot = async (bg) => {
    await page("capture(" + JSON.stringify(bg === 0 ? "#000" : "#fff") + ")");
    const { data } = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
    return { bg, img: decodePng(Buffer.from(data, "base64")) };
  };

  try {
    await send("Page.enable");
    await send("Runtime.enable");
    await send("Network.setCacheDisabled", { cacheDisabled: true });
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await send("Emulation.setDeviceMetricsOverride", {
      ...viewport,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await send("Page.navigate", { url: origin + "/__blank" });
    const blankReady = () =>
      evaluate("document.title === 'blank' && document.readyState === 'complete'").catch(
        () => false,
      );
    if (!(await waitFor(blankReady, 10_000))) throw new Error("setup: blank page never loaded");
    const usesLayer = c.state.annotations.some((a) => a.kind === "image");
    const record = {
      id: "wysiwyg-" + c.id.replace(/[^a-z0-9]+/gi, "-"),
      name: c.src + ".png",
      src: c.src,
      state: c.state,
      extras: usesLayer ? [{ id: "asset-layer", name: "layer.png", src: "layer" }] : [],
    };
    await evaluate("(" + seedProject.toString() + ")(" + JSON.stringify(record) + ")");
    await send("Page.navigate", { url: origin + "/" });
    await settle();
    const checkpoints = [];
    let previous = null;
    for (let g = 0; g <= c.gestures.length; g++) {
      if (g > 0) {
        for (const action of c.gestures[g - 1]) await act(action);
        await settle();
      }
      const name = g === 0 ? "rest" : "gesture-" + g;
      const exp = await exportPng();
      await sleep(300);
      const guess = await page("outputRect(" + exp.width + "," + exp.height + ")");
      const coverCall = "covered(" + [guess.x, guess.y, exp.width, exp.height].join(",") + ")";
      const clear = await waitFor(
        async () => ((await page(coverCall)).length === 0 ? "clear" : null),
        8_000,
      );
      if (clear === null)
        throw new Error(
          "setup: something covers the stage: " + (await page(coverCall)).join(" | "),
        );
      const shots = [await shoot(0), await shoot(255)];
      await page("capture(null)");
      const result = compare(exp, shots, guess);
      const hash = pixelHash(exp);
      const noEffect = previous !== null && previous === hash;
      previous = hash;
      if (artifacts !== null && result.diff > 0)
        writeArtifacts(
          path.join(artifacts, c.id.replace(/\//g, "__")),
          name,
          exp,
          shots,
          result,
          result.mask,
        );
      checkpoints.push({
        name,
        size: exp.width + "x" + exp.height,
        diff: result.diff,
        located: guess.found,
        offset: [result.ox - Math.round(guess.x), result.oy - Math.round(guess.y)],
        hash,
        noEffect,
      });
    }
    return { checkpoints };
  } finally {
    for (const fn of cleanup.toReversed()) await fn();
    rmSync(downloadDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Scoring

const say = (line) => process.stdout.write(line + "\n");

async function scoreAll() {
  const only = arg("--only") === null ? null : new RegExp(arg("--only"));
  const jsonOut = arg("--json");
  const artifacts = arg("--artifacts") === null ? null : path.resolve(arg("--artifacts"));
  const holdoutOnly = process.argv.includes("--holdout-only");
  const withHoldout = !process.argv.includes("--no-holdout");
  const writeFrozen = process.argv.includes("--write-frozen");
  const jobs = Number(arg("--jobs") ?? 3);
  const chromePath = findChrome();
  if (chromePath === null)
    throw new Error(
      "No Chromium found. Set CHROME_PATH or install Playwright's " + PINNED_BUILD + ".",
    );

  const blindReasons = [];
  const lists = [
    [CASES, EXPECTED_CASES, "case"],
    [HOLDOUT, EXPECTED_HOLDOUT, "holdout"],
  ];
  for (const [list, expected, name] of lists) {
    const ids = new Set(list.map((c) => c.id));
    if (list.length !== expected || ids.size !== expected)
      blindReasons.push(
        name + " list has " + list.length + " entries (" + ids.size + " unique), want " + expected,
      );
  }
  const fixtures = new Map();
  const fixtureHashes = {};
  for (const [name, make] of Object.entries(FIXTURE_SPECS)) {
    const img = make();
    fixtureHashes[name] = pixelHash(img);
    if (!writeFrozen && FIXTURE_HASHES[name] !== fixtureHashes[name])
      blindReasons.push(
        "fixture " + name + " draws " + fixtureHashes[name] + ", frozen " + FIXTURE_HASHES[name],
      );
    fixtures.set(name, encodePng(img));
  }
  const frozen = existsSync(frozenFile) ? JSON.parse(readFileSync(frozenFile, "utf8")) : null;
  if (frozen === null && !writeFrozen)
    blindReasons.push("no frozen file " + path.basename(frozenFile));

  const scratch = mkdtempSync(path.join(process.env.TMPDIR || tmpdir(), "wysiwyg-"));
  const cleanup = [() => rmSync(scratch, { recursive: true, force: true })];
  process.on("exit", () => {
    for (const fn of cleanup.toReversed()) fn();
  });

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
  dist = path.resolve(dist);
  const server = await staticServer(dist, fixtures);
  cleanup.push(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;

  const chrome = spawn(
    chromePath,
    [
      "--headless",
      "--no-sandbox",
      "--no-first-run",
      "--remote-debugging-port=0",
      "--force-color-profile=srgb",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--user-data-dir=" + path.join(scratch, "profile"),
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  cleanup.push(() => chrome.kill("SIGKILL"));
  const listening = new RegExp("DevTools listening on (ws://[^ \n]+)");
  const wsUrl = await withTimeout(
    new Promise((resolve, reject) => {
      let log = "";
      chrome.stderr.on("data", (chunk) => {
        log += chunk;
        const match = listening.exec(log);
        if (match) resolve(match[1]);
      });
      chrome.on("exit", (code) => reject(new Error("Chromium exited with " + code + ": " + log)));
    }),
    30_000,
    "Chromium start",
  );
  const browser = cdp(wsUrl);
  await browser.opened;
  cleanup.push(() => browser.close());
  const browserVersion = (await browser.send("Browser.getVersion")).product;
  if (frozen !== null && !writeFrozen) {
    if (frozen.browser !== browserVersion)
      blindReasons.push("browser " + browserVersion + ", frozen with " + frozen.browser);
    const sameCases = JSON.stringify(frozen.cases) === JSON.stringify(CASES.map((c) => c.id));
    const sameHoldout = JSON.stringify(frozen.holdout) === JSON.stringify(HOLDOUT.map((c) => c.id));
    if (!sameCases || !sameHoldout) blindReasons.push("case list differs from the frozen one");
  }
  const env = { browser, origin, scratch, artifacts };

  const describe = (row) =>
    row.error ??
    row.checkpoints
      .map(
        (p) =>
          p.name +
          "=" +
          p.diff +
          (p.noEffect ? "(no effect)" : "") +
          (p.located ? "" : "(unlocated)"),
      )
      .join(" ");
  const pool = async (list) => {
    const rows = Array.from({ length: list.length });
    let next = 0;
    const worker = async () => {
      for (;;) {
        const i = next++;
        if (i >= list.length) return;
        const c = list[i];
        const started = Date.now();
        let row;
        try {
          row = { id: c.id, ...(await withTimeout(runOne(env, c), CASE_TIMEOUT_MS, c.id)) };
        } catch (error) {
          row = { id: c.id, error: error.message };
        }
        row.ms = Date.now() - started;
        const restHash = row.checkpoints?.[0]?.hash;
        row.exportChanged =
          !writeFrozen &&
          frozen !== null &&
          restHash !== undefined &&
          frozen.exports?.[c.id] !== restHash;
        const pixels =
          row.error !== undefined
            ? MISSING_PENALTY
            : row.checkpoints.reduce(
                (s, p) => s + p.diff + (p.noEffect ? NO_EFFECT_PENALTY : 0),
                0,
              );
        row.cost = pixels + (row.exportChanged ? EXPORT_PENALTY : 0);
        row.pass = row.cost === 0;
        rows[i] = row;
        say(
          (row.pass ? "PASS " : "FAIL ") +
            c.id +
            "  " +
            describe(row) +
            (row.exportChanged ? "  EXPORT CHANGED" : "") +
            "  (" +
            Math.round(row.ms / 1000) +
            " s)",
        );
      }
    };
    await Promise.all(Array.from({ length: Math.min(jobs, list.length) }, worker));
    return rows;
  };

  const wanted = (c) => only === null || only.test(c.id);
  const run = async () => {
    if (blindReasons.length > 0) return null;
    const main = holdoutOnly ? [] : await pool(CASES.filter(wanted));
    const holdout = withHoldout ? await pool(HOLDOUT.filter(wanted)) : [];
    return { main, holdout };
  };
  const result = await withTimeout(run(), TOTAL_TIMEOUT_MS, "bench");
  const allRows = result === null ? [] : [...result.main, ...result.holdout];

  if (writeFrozen && result !== null) {
    const errors = allRows.filter((r) => r.error !== undefined);
    if (errors.length > 0 || only !== null || !withHoldout || holdoutOnly) {
      const why =
        errors.length > 0 ? errors.map((r) => r.id + ": " + r.error).join("; ") : "run every case";
      blindReasons.push("not freezing: " + why);
    } else {
      const exports = {};
      for (const row of allRows) exports[row.id] = row.checkpoints[0].hash;
      const body = {
        browser: browserVersion,
        fixtures: fixtureHashes,
        cases: CASES.map((c) => c.id),
        holdout: HOLDOUT.map((c) => c.id),
        exports,
      };
      writeFileSync(frozenFile, JSON.stringify(body, null, 2) + "\n");
      say(
        "wrote " + path.relative(process.cwd(), frozenFile) + "; copy these into FIXTURE_HASHES:",
      );
      say(JSON.stringify(fixtureHashes));
    }
  }

  const blind = blindReasons.length > 0;
  const byId = new Map((result?.main ?? []).map((r) => [r.id, r]));
  let score = 0;
  let failing = 0;
  for (const c of CASES) {
    const row = byId.get(c.id);
    const cost = row === undefined ? MISSING_PENALTY : row.cost;
    score += cost;
    if (cost > 0) failing++;
  }
  if (blind) {
    score = CASES.length * MISSING_PENALTY;
    failing = CASES.length;
  }
  const holdoutPassed = blind ? 0 : (result?.holdout ?? []).filter((r) => r.pass).length;
  const exportDrift = allRows.filter((r) => r.exportChanged).length;
  if (jsonOut)
    writeFileSync(
      jsonOut,
      JSON.stringify(
        { score, failing, holdoutPassed, exportDrift, blindReasons, rows: allRows },
        null,
        2,
      ),
    );
  for (const reason of blindReasons) say("BLIND " + reason);
  if (holdoutOnly) {
    const rows = result?.holdout ?? [];
    const complete =
      !blind && rows.length === HOLDOUT.length && rows.every((r) => r.error === undefined);
    say("HOLDOUT " + holdoutPassed + "/" + HOLDOUT.length);
    say(
      "DIFF " +
        (complete ? rows.reduce((s, r) => s + r.cost, 0) : HOLDOUT.length * MISSING_PENALTY),
    );
    process.exit(complete ? 0 : 2);
  }
  say("EXPORT_DRIFT " + exportDrift);
  say("FAILING " + failing);
  say("HOLDOUT " + holdoutPassed + "/" + HOLDOUT.length);
  say("DIFF " + score);
  const incomplete =
    blind || allRows.some((r) => r.error !== undefined) || CASES.some((c) => !byId.has(c.id));
  process.exit(incomplete ? 2 : 0);
}

scoreAll().catch((error) => {
  console.warn(error);
  say("FAILING " + CASES.length);
  say("HOLDOUT 0/" + HOLDOUT.length);
  say("DIFF " + CASES.length * MISSING_PENALTY);
  process.exit(2);
});
