#!/usr/bin/env node
/**
 * Builds the phone-format fixtures for format-matrix.mjs: every still a current iPhone, Pixel,
 * Samsung or screen recorder writes, generated from a synthetic pattern (never a real photo).
 *
 *   node apps/web/bench/make-format-fixtures.mjs [--set main|holdout|all]
 *
 * Writes apps/web/bench/fixtures/formats{,-holdout}/ with the files and a manifest.json that holds,
 * per case, how the file is opened, the size it must display at (orientation applied) and a
 * 32x32 RGB fingerprint of what it must look like (alpha composited over black).
 *
 * Needs ffmpeg (libx265, libaom-av1, libwebp_anim) and uv, which runs pillow-heif (libheif with
 * x265) for the libheif-written HEIC files. Apple-shaped HEIC (512 px tile grids, irot/imir,
 * thumbnails, Exif and gain-map auxiliary images, idat grid data) is muxed here from ffmpeg's
 * x265 tiles, so the corpus does not depend on one HEIF writer. These tools run only when the
 * fixtures are rebuilt; the bench reads the committed files.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseFixtureArgs } from "./fixture-args.mjs";

const parsed = parseFixtureArgs(process.argv.slice(2));
if (parsed.kind === "invalid") {
  console.error(parsed.message + "\nusage: node make-format-fixtures.mjs [--set main|holdout|all]");
  process.exit(2);
}
const set = parsed.set;
const here = path.dirname(new URL(import.meta.url).pathname);
const scratch = mkdtempSync(path.join(tmpdir(), "format-fixtures-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));
const FP = 32;

// ---------------------------------------------------------------------------
// Pattern and pixels

/**
 * Four colored quadrants (so each of the 8 orientations looks different), a gradient across
 * each, and a dark disc off-center. variant shifts the colors so decoy images differ.
 */
function patternRaw(width, height, { variant = 0, alpha = false } = {}) {
  const out = path.join(
    scratch,
    "pat-" + width + "x" + height + "-" + variant + (alpha ? "a" : "") + ".raw",
  );
  const base = [
    [200, 60, 60],
    [60, 180, 70],
    [60, 80, 200],
    [220, 200, 60],
  ];
  const rot = (i) => base[(i + variant) % 4];
  const chan = (c) => {
    const q = (i) => rot(i)[c];
    return (
      "if(lt(hypot(X-0.3*W,Y-0.35*H),0.08*min(W,H)),25," +
      "clip(if(lt(Y,H/2),if(lt(X,W/2)," +
      q(0) +
      "," +
      q(1) +
      "),if(lt(X,W/2)," +
      q(2) +
      "," +
      q(3) +
      "))" +
      "+50*(mod(X,W/2)/(W/2)-0.5),0,255))"
    );
  };
  const a = "if(lt(X,W*0.2),0,if(lt(X,W*0.3),128,255))";
  const fmt = alpha ? "rgba" : "rgb24";
  ff([
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=" + width + "x" + height + ":d=1,format=" + (alpha ? "rgba" : "rgb24"),
    "-frames:v",
    "1",
    "-vf",
    "geq=r='" +
      chan(0) +
      "':g='" +
      chan(1) +
      "':b='" +
      chan(2) +
      "'" +
      (alpha ? ":a='" + a + "'" : ""),
    "-f",
    "rawvideo",
    "-pix_fmt",
    fmt,
    out,
  ]);
  return { file: out, width, height, channels: alpha ? 4 : 3 };
}

function ff(args) {
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    stdio: ["ignore", "inherit", "inherit"],
    maxBuffer: 1 << 30,
  });
}

const rawInput = (img) => [
  "-f",
  "rawvideo",
  "-pix_fmt",
  img.channels === 4 ? "rgba" : "rgb24",
  "-s",
  img.width + "x" + img.height,
  "-i",
  img.file,
];

/** Applies an ffmpeg filter to a raw image, giving a raw image. */
function transform(img, filter, tag, size = null) {
  const out = img.file.replace(/\.raw$/, "-" + tag + ".raw");
  ff([
    ...rawInput(img),
    "-vf",
    filter,
    "-f",
    "rawvideo",
    "-pix_fmt",
    img.channels === 4 ? "rgba" : "rgb24",
    out,
  ]);
  if (size !== null) return { ...img, file: out, ...size };
  const swap = /transpose/.test(filter);
  return {
    ...img,
    file: out,
    width: swap ? img.height : img.width,
    height: swap ? img.width : img.height,
  };
}

/**
 * The stored pixels for a displayed image and an EXIF-style orientation (1..8): the inverse of
 * what a viewer applies.
 */
const STORE_FOR_ORIENTATION = {
  1: null,
  2: "hflip",
  3: "hflip,vflip",
  4: "vflip",
  5: "transpose=0",
  6: "transpose=2",
  7: "transpose=3",
  8: "transpose=1",
};

function stored(img, orientation) {
  const filter = STORE_FOR_ORIENTATION[orientation];
  return filter === null ? img : transform(img, filter, "o" + orientation);
}

/** 32x32 RGB fingerprint, alpha composited over black, as base64. */
function fingerprint(img) {
  const rgba = execFileSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      ...rawInput(img),
      "-vf",
      "scale=" + FP + ":" + FP + ":flags=area,format=rgba",
      "-f",
      "rawvideo",
      "-",
    ],
    { maxBuffer: 1 << 30 },
  );
  const rgb = Buffer.alloc(FP * FP * 3);
  for (let i = 0; i < FP * FP; i++) {
    const a = img.channels === 4 ? rgba[i * 4 + 3] / 255 : 1;
    for (let c = 0; c < 3; c++) rgb[i * 3 + c] = Math.round(rgba[i * 4 + c] * a);
  }
  return rgb.toString("base64");
}

function toPng(img, out) {
  ff([...rawInput(img), "-frames:v", "1", out]);
}

// ---------------------------------------------------------------------------
// HEVC tiles from x265

function hevcFrames(img, { tile, bits = 8, qp = 22 }) {
  const out = path.join(scratch, "t" + Math.random().toString(36).slice(2) + ".hevc");
  const cols = tile ? Math.ceil(img.width / tile) : 1;
  const rows = tile ? Math.ceil(img.height / tile) : 1;
  const filters = [];
  if (tile) {
    filters.push("pad=" + cols * tile + ":" + rows * tile + ":0:0:color=gray");
    filters.push("untile=" + cols + "x" + rows);
  } else if (img.width % 2 || img.height % 2) {
    throw new Error("x265 needs even sizes; use a grid or pillow-heif for odd ones");
  }
  filters.push("format=" + (bits === 10 ? "yuv420p10le" : "yuv420p"));
  ff([
    ...rawInput(img),
    "-vf",
    filters.join(","),
    "-color_primaries",
    "bt709",
    "-color_trc",
    "iec61966-2-1",
    "-colorspace",
    "bt709",
    "-color_range",
    "pc",
    "-c:v",
    "libx265",
    "-preset",
    "medium",
    "-x265-params",
    "keyint=1:bframes=0:aud=1:repeat-headers=0:info=0:qp=" +
      qp +
      ":log-level=error:range=full:colorprim=bt709:transfer=iec61966-2-1:colormatrix=bt709",
    "-f",
    "hevc",
    out,
  ]);
  const nals = splitAnnexB(readFileSync(out));
  const params = { vps: [], sps: [], pps: [] };
  const frames = [];
  let current = null;
  for (const nal of nals) {
    const type = (nal[0] >> 1) & 0x3f;
    if (type === 32) params.vps.push(nal);
    else if (type === 33) params.sps.push(nal);
    else if (type === 34) params.pps.push(nal);
    else if (type === 35) {
      current = [];
      frames.push(current);
    } else if (type < 32) current.push(nal);
  }
  const expected = cols * rows;
  if (frames.length !== expected)
    throw new Error("x265 gave " + frames.length + " frames, wanted " + expected);
  return {
    hvcC: hvcC(params, bits),
    cols,
    rows,
    tile,
    items: frames.map((f) => Buffer.concat(f.map((n) => Buffer.concat([u32(n.length), n])))),
  };
}

function splitAnnexB(buf) {
  const starts = [];
  for (let i = 0; i + 3 <= buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      starts.push(i + 3);
      i += 2;
    }
  }
  return starts.map((s, k) => {
    let end = k + 1 < starts.length ? starts[k + 1] - 3 : buf.length;
    while (end > s && buf[end - 1] === 0) end--;
    return buf.subarray(s, end);
  });
}

function rbsp(nal) {
  const out = [];
  for (let i = 0; i < nal.length; i++) {
    if (i >= 2 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue;
    out.push(nal[i]);
  }
  return Buffer.from(out);
}

function hvcC(params, bits) {
  const sps = rbsp(params.sps[0]);
  // NAL header (2) + vps id/max sub layers/nesting (1), then profile_tier_level: 12 bytes.
  const ptl = sps.subarray(3, 15);
  const arrays = [
    [32, params.vps],
    [33, params.sps],
    [34, params.pps],
  ];
  const head = Buffer.alloc(23);
  head[0] = 1;
  ptl.copy(head, 1, 0, 12); // profile space/tier/idc, compat flags (4), constraint flags (6), level
  head.writeUInt16BE(0xf000, 13);
  head[15] = 0xfc;
  head[16] = 0xfc | 1; // 4:2:0
  head[17] = 0xf8 | (bits - 8);
  head[18] = 0xf8 | (bits - 8);
  head.writeUInt16BE(0, 19);
  head[21] = (0 << 6) | (1 << 3) | (1 << 2) | 3;
  head[22] = arrays.length;
  const body = arrays.map(([type, list]) =>
    Buffer.concat([
      Buffer.from([0x80 | type]),
      u16(list.length),
      ...list.flatMap((n) => [u16(n.length), n]),
    ]),
  );
  return Buffer.concat([head, ...body]);
}

// ---------------------------------------------------------------------------
// ISOBMFF / HEIF muxing

const u8 = (v) => Buffer.from([v]);
const u16 = (v) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(v);
  return b;
};
const u32 = (v) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(v);
  return b;
};
const str = (s) => Buffer.from(s, "latin1");
const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([u32(8 + body.length), str(type), body]);
};
const fullBox = (type, version, flags, ...parts) =>
  box(
    type,
    u8(version),
    Buffer.from([(flags >> 16) & 255, (flags >> 8) & 255, flags & 255]),
    ...parts,
  );

const prop = {
  hvcC: (rec) => box("hvcC", rec),
  ispe: (w, h) => fullBox("ispe", 0, 0, u32(w), u32(h)),
  irot: (angle) => box("irot", u8(angle & 3)),
  imir: (axis) => box("imir", u8(axis & 1)),
  nclx: (primaries = 1, transfer = 13, matrix = 1, full = true) =>
    box("colr", str("nclx"), u16(primaries), u16(transfer), u16(matrix), u8(full ? 0x80 : 0)),
  pixi: (bits) => fullBox("pixi", 0, 0, u8(3), u8(bits), u8(bits), u8(bits)),
  auxC: (urn) => fullBox("auxC", 0, 0, str(urn + "\0")),
};

/**
 * items: [{ id, type, hidden, data (Buffer), inIdat, props: [Buffer], essential: [bool] }]
 * refs: [{ type, from, to: [ids] }]
 */
function muxHeif({
  brands = ["mif1", "MiHE", "MiPr", "miaf", "MiHB", "heic"],
  primary,
  items,
  refs,
  trailer = null,
}) {
  const ftyp = box("ftyp", str("heic"), u32(0), ...brands.map(str));
  const ipco = [];
  const propIndex = (p) => {
    const hit = ipco.findIndex((q) => q.equals(p));
    if (hit >= 0) return hit + 1;
    ipco.push(p);
    return ipco.length;
  };
  const assoc = items.map((it) => ({
    id: it.id,
    list: it.props.map((p, k) => ({ index: propIndex(p), essential: it.essential?.[k] ?? false })),
  }));
  if (ipco.length > 127) throw new Error("too many properties");
  const ipma = fullBox(
    "ipma",
    0,
    0,
    u32(assoc.length),
    ...assoc.map((a) =>
      Buffer.concat([
        u16(a.id),
        u8(a.list.length),
        ...a.list.map((p) => u8((p.essential ? 0x80 : 0) | p.index)),
      ]),
    ),
  );
  const iprp = box("iprp", box("ipco", ...ipco), ipma);
  const hdlr = fullBox("hdlr", 0, 0, u32(0), str("pict"), u32(0), u32(0), u32(0), str("\0"));
  const pitm = fullBox("pitm", 0, 0, u16(primary));
  const iinf = fullBox(
    "iinf",
    0,
    0,
    u16(items.length),
    ...items.map((it) =>
      fullBox("infe", 2, it.hidden ? 1 : 0, u16(it.id), u16(0), str(it.type), str("\0")),
    ),
  );
  const iref = refs.length
    ? fullBox(
        "iref",
        0,
        0,
        ...refs.map((r) => box(r.type, u16(r.from), u16(r.to.length), ...r.to.map(u16))),
      )
    : Buffer.alloc(0);
  const idatData = Buffer.concat(items.filter((i) => i.inIdat).map((i) => i.data));
  const idat = idatData.length ? box("idat", idatData) : Buffer.alloc(0);
  const build = (mdatStart) => {
    let mdatOff = mdatStart;
    let idatOff = 0;
    const entries = items.map((it) => {
      const len = it.data.length;
      let off;
      if (it.inIdat) {
        off = idatOff;
        idatOff += len;
      } else {
        off = mdatOff;
        mdatOff += len;
      }
      return Buffer.concat([
        u16(it.id),
        u16(it.inIdat ? 1 : 0),
        u16(0),
        u16(1),
        u32(off),
        u32(len),
      ]);
    });
    const iloc = fullBox("iloc", 1, 0, u8(0x44), u8(0x00), u16(items.length), ...entries);
    return fullBox("meta", 0, 0, hdlr, pitm, iloc, iinf, iref, iprp, idat);
  };
  const metaProbe = build(0);
  const mdatStart = ftyp.length + metaProbe.length + 8;
  const meta = build(mdatStart);
  const mdat = box("mdat", ...items.filter((i) => !i.inIdat).map((i) => i.data));
  return Buffer.concat([ftyp, meta, mdat, ...(trailer ? [trailer] : [])]);
}

/** A TIFF (big-endian) with IFD0 ASCII/SHORT entries, for Exif blobs. */
function tiff(entries) {
  const sorted = entries.toSorted((a, b) => a.tag - b.tag);
  const ifdSize = 2 + sorted.length * 12 + 4;
  let dataOff = 8 + ifdSize;
  const extra = [];
  const ents = sorted.map((e) => {
    const b = Buffer.alloc(12);
    b.writeUInt16BE(e.tag, 0);
    if (e.short !== undefined) {
      b.writeUInt16BE(3, 2);
      b.writeUInt32BE(1, 4);
      b.writeUInt16BE(e.short, 8);
    } else {
      const bytes = Buffer.isBuffer(e.bytes) ? e.bytes : str(e.ascii + "\0");
      b.writeUInt16BE(e.bytes ? 7 : 2, 2);
      b.writeUInt32BE(bytes.length, 4);
      if (bytes.length <= 4) bytes.copy(b, 8);
      else {
        b.writeUInt32BE(dataOff, 8);
        extra.push(bytes);
        dataOff += bytes.length + (bytes.length % 2);
        if (bytes.length % 2) extra.push(Buffer.alloc(1));
      }
    }
    return b;
  });
  return Buffer.concat([str("MM"), u16(42), u32(8), u16(sorted.length), ...ents, u32(0), ...extra]);
}

const APPLE_EXIF = (orientation, liveId) =>
  tiff([
    { tag: 0x010f, ascii: "Apple" },
    { tag: 0x0110, ascii: "iPhone 15 Pro" },
    { tag: 0x0112, short: orientation },
    { tag: 0x0131, ascii: "17.1" },
    ...(liveId
      ? [{ tag: 0x927c, bytes: Buffer.concat([str("Apple iOS\0\0\x01MM"), str(liveId + "\0")]) }]
      : []),
  ]);

const exifItem = (t) => Buffer.concat([u32(6), str("Exif\0\0"), t]);

/**
 * Apple-shaped HEIC: a grid of 512 px tiles (or one image), with optional irot/imir, Exif,
 * thumbnail, gain-map auxiliary image, decoy first image and trailing box.
 */
function appleHeic(display, opts) {
  const {
    orientation = 1,
    tile = 512,
    bits = 8,
    irot = 0,
    imir = null,
    exif = null,
    thumbnail = true,
    gainmap = false,
    decoy = false,
    trailer = null,
    primaries = 1,
  } = opts;
  const pixels = opts.storedOverride ?? stored(display, orientation);
  const enc = hevcFrames(pixels, { tile, bits });
  const items = [];
  const refs = [];
  let nextId = 1;
  const decoyId = decoy ? nextId++ : 0;
  const thumbId = thumbnail ? nextId++ : 0;
  if (decoy) {
    const d = hevcFrames(patternRaw(640, 480, { variant: 2 }), { tile: 0 });
    items.push({
      id: decoyId,
      type: "hvc1",
      data: d.items[0],
      props: [prop.hvcC(d.hvcC), prop.ispe(640, 480), prop.nclx()],
      essential: [true, false, false],
    });
  }
  const transforms = [];
  const ess = [];
  if (irot) {
    transforms.push(prop.irot(irot));
    ess.push(true);
  }
  if (imir !== null) {
    transforms.push(prop.imir(imir));
    ess.push(true);
  }
  const color = [prop.nclx(primaries), prop.pixi(bits)];
  let primaryId;
  if (tile) {
    primaryId = nextId++;
    const tileIds = enc.items.map(() => nextId++);
    const big = pixels.width > 65535 || pixels.height > 65535;
    const gd = Buffer.concat([
      u8(0),
      u8(big ? 1 : 0),
      u8(enc.rows - 1),
      u8(enc.cols - 1),
      ...(big ? [u32(pixels.width), u32(pixels.height)] : [u16(pixels.width), u16(pixels.height)]),
    ]);
    items.push({
      id: primaryId,
      type: "grid",
      data: gd,
      inIdat: true,
      props: [prop.ispe(pixels.width, pixels.height), ...color, ...transforms],
      essential: [false, false, false, ...ess],
    });
    enc.items.forEach((data, k) =>
      items.push({
        id: tileIds[k],
        type: "hvc1",
        hidden: true,
        data,
        props: [prop.hvcC(enc.hvcC), prop.ispe(tile, tile)],
        essential: [true, false],
      }),
    );
    refs.push({ type: "dimg", from: primaryId, to: tileIds });
  } else {
    primaryId = nextId++;
    items.push({
      id: primaryId,
      type: "hvc1",
      data: enc.items[0],
      props: [prop.hvcC(enc.hvcC), prop.ispe(pixels.width, pixels.height), ...color, ...transforms],
      essential: [true, false, false, false, ...ess],
    });
  }
  if (thumbnail) {
    const tw = 320;
    const th = Math.round(((pixels.height / pixels.width) * 320) / 2) * 2;
    const small = transform(pixels, "scale=" + tw + ":" + th, "thumb", { width: tw, height: th });
    const t = hevcFrames(small, { tile: 0 });
    items.push({
      id: thumbId,
      type: "hvc1",
      data: t.items[0],
      props: [prop.hvcC(t.hvcC), prop.ispe(tw, th), prop.nclx(), ...transforms],
      essential: [true, false, false, ...ess],
    });
    refs.push({ type: "thmb", from: thumbId, to: [primaryId] });
  }
  if (gainmap) {
    const gw = Math.round(pixels.width / 4 / 2) * 2;
    const gh = Math.round(pixels.height / 4 / 2) * 2;
    const gray = transform(pixels, "scale=" + gw + ":" + gh + ",hue=s=0,negate", "gain", {
      width: gw,
      height: gh,
    });
    const g = hevcFrames(gray, { tile: 0 });
    const gid = nextId++;
    items.push({
      id: gid,
      type: "hvc1",
      hidden: true,
      data: g.items[0],
      props: [
        prop.hvcC(g.hvcC),
        prop.ispe(gw, gh),
        prop.auxC("urn:com:apple:photo:2020:aux:hdrgainmap"),
      ],
      essential: [true, false, false],
    });
    refs.push({ type: "auxl", from: gid, to: [primaryId] });
  }
  if (exif) {
    const eid = nextId++;
    items.push({ id: eid, type: "Exif", hidden: true, data: exifItem(exif), props: [] });
    refs.push({ type: "cdsc", from: eid, to: [primaryId] });
  }
  return muxHeif({ primary: primaryId, items, refs, trailer });
}

// ---------------------------------------------------------------------------
// pillow-heif (libheif + x265) writers

function pillowHeif(jobs) {
  const spec = path.join(scratch, "heif-jobs.json");
  writeFileSync(spec, JSON.stringify(jobs));
  const script = [
    "import json, sys",
    "import pillow_heif",
    "from PIL import Image",
    "for job in json.load(open(sys.argv[1])):",
    "    ims = []",
    "    for f in job['frames']:",
    "        mode = 'RGBA' if f['channels'] == 4 else 'RGB'",
    "        im = Image.frombytes(mode, (f['width'], f['height']), open(f['file'], 'rb').read())",
    "        if job.get('bits') == 10:",
    "            raw = im.tobytes()",
    "            wide = bytearray(len(raw) * 2)",
    "            for i, v in enumerate(raw):",
    "                w = v * 257",
    "                wide[2 * i] = w & 255",
    "                wide[2 * i + 1] = w >> 8",
    "            hf = pillow_heif.from_bytes(mode + ';16', im.size, bytes(wide))",
    "            hf.save(job['out'], quality=90)",
    "            ims = None",
    "            break",
    "        ims.append(im)",
    "    if ims is None:",
    "        continue",
    "    pillow_heif.register_heif_opener()",
    "    opts = dict(quality=90, save_all=True, append_images=ims[1:], format='HEIF')",
    "    if 'primary' in job:",
    "        opts['primary_index'] = job['primary']",
    "    ims[0].save(job['out'], **opts)",
  ].join("\n");
  const py = path.join(scratch, "heif.py");
  writeFileSync(py, script);
  execFileSync(
    "uv",
    [
      "run",
      "--no-project",
      "--with",
      "pillow-heif==1.1.1",
      "--with",
      "pillow==12.0.0",
      "python",
      "-I",
      py,
      spec,
    ],
    {
      stdio: ["ignore", "inherit", "inherit"],
      env: { ...process.env, UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? path.join(scratch, "uv") },
    },
  );
}

// ---------------------------------------------------------------------------
// JPEG helpers

function jpeg(img, quality = 3) {
  const out = path.join(scratch, "j" + Math.random().toString(36).slice(2) + ".jpg");
  ff([...rawInput(img), "-frames:v", "1", "-q:v", String(quality), "-pix_fmt", "yuvj420p", out]);
  return readFileSync(out);
}

/** Inserts APP segments right after SOI. */
function withApp(jpg, segments) {
  return Buffer.concat([jpg.subarray(0, 2), ...segments, jpg.subarray(2)]);
}
const app = (marker, payload) =>
  Buffer.concat([Buffer.from([0xff, marker]), u16(payload.length + 2), payload]);
const app1Exif = (t) => app(0xe1, Buffer.concat([str("Exif\0\0"), t]));
const app1Xmp = (xml) =>
  app(0xe1, Buffer.concat([str("http://ns.adobe.com/xap/1.0/\0"), str(xml)]));

function tinyMp4() {
  const out = path.join(scratch, "motion.mp4");
  ff([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=320x240:d=1:r=15",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "+faststart",
    out,
  ]);
  return readFileSync(out);
}

// ---------------------------------------------------------------------------
// The cases

const cases = { main: [], holdout: [] };

function add(setName, c) {
  cases[setName].push(c);
}

function buildMain(dir) {
  const write = (name, bytes) => writeFileSync(path.join(dir, name), bytes);
  const entry = (id, file, display, open = { via: "chooser" }, extra = {}) =>
    add("main", {
      id,
      file,
      open,
      width: display.width,
      height: display.height,
      fingerprint: fingerprint(display),
      ...extra,
    });

  // iPhone (HEIC, Apple-shaped)
  {
    const d = patternRaw(3024, 4032);
    write("iphone-portrait.heic", appleHeic(d, { orientation: 6, irot: 3, exif: APPLE_EXIF(6) }));
    entry("iphone-portrait-grid", "iphone-portrait.heic", d);
  }
  {
    const d = patternRaw(4032, 3024, { variant: 1 });
    write("iphone-landscape.heic", appleHeic(d, { exif: APPLE_EXIF(1) }));
    entry("iphone-landscape-no-mime", "iphone-landscape.heic", d, { via: "drop", type: "" });
  }
  {
    const d = patternRaw(8064, 6048);
    write("iphone-48mp.heic", appleHeic(d, { exif: APPLE_EXIF(1) }));
    entry("iphone-48mp-grid", "iphone-48mp.heic", d);
  }
  {
    const d = patternRaw(1080, 1440, { variant: 3 });
    write(
      "iphone-selfie.heic",
      appleHeic(d, { orientation: 5, irot: 3, imir: 1, exif: APPLE_EXIF(5) }),
    );
    entry("iphone-selfie-mirrored", "iphone-selfie.heic", d);
  }
  {
    const d = patternRaw(4032, 3024, { variant: 2 });
    write("iphone-hdr.heic", appleHeic(d, { gainmap: true, exif: APPLE_EXIF(1) }));
    entry("iphone-hdr-gainmap", "iphone-hdr.heic", d);
  }
  {
    const d = patternRaw(3024, 4032, { variant: 1 });
    write(
      "IMG_0042.HEIC",
      appleHeic(d, {
        orientation: 6,
        irot: 3,
        exif: APPLE_EXIF(6, "8A1F3C2E-5B7D-4E9A-9C21-0D6B3F4A1E55"),
      }),
    );
    entry("live-photo-still-heic", "IMG_0042.HEIC", d, {
      via: "drop",
      type: "application/octet-stream",
    });
  }
  {
    const d = patternRaw(1600, 1200);
    write("burst-primary-second.heic", appleHeic(d, { tile: 0, decoy: true, thumbnail: false }));
    entry("heic-primary-not-first", "burst-primary-second.heic", d);
  }
  {
    const d = patternRaw(1600, 1200, { variant: 3 });
    const motion = tinyMp4();
    write(
      "samsung-motion.heic",
      appleHeic(d, { tile: 0, trailer: box("mpvd", motion), thumbnail: false }),
    );
    entry("samsung-motion-photo-heic", "samsung-motion.heic", d);
  }
  {
    const d = patternRaw(2048, 1536, { variant: 2 });
    write("heic-p3.heic", appleHeic(d, { tile: 512, primaries: 12, thumbnail: false }));
    // nclx P3 primaries with values meant as sRGB are out of scope (color is P19); the case
    // checks the grid opens and is not wildly off, so its tolerance matches the others.
    entry("heic-grid-p3-tagged", "heic-p3.heic", d, { via: "chooser" }, { tolerance: 24 });
  }
  // libheif-written HEIC (Samsung/Android writers use libheif-like single images)
  const jobs = [];
  {
    const d = patternRaw(1200, 900);
    jobs.push({ out: path.join(dir, "samsung.heic"), frames: [d] });
    entry("libheif-single", "samsung.heic", d);
  }
  {
    const d = patternRaw(1600, 1200, { variant: 1 });
    jobs.push({ out: path.join(dir, "pixel-10bit.heic"), frames: [d], bits: 10 });
    entry("libheif-10bit", "pixel-10bit.heic", d);
  }
  {
    const d = patternRaw(1000, 750, { variant: 2 });
    jobs.push({ out: path.join(dir, "photo.heif"), frames: [d] });
    entry("heif-extension-no-mime", "photo.heif", d, { via: "drop", type: "" });
  }
  {
    const d = patternRaw(1001, 751, { variant: 3 });
    jobs.push({ out: path.join(dir, "odd-size.heic"), frames: [d] });
    entry("libheif-odd-size-clap", "odd-size.heic", d);
  }
  {
    const d = patternRaw(800, 600, { alpha: true });
    jobs.push({ out: path.join(dir, "sticker-alpha.heic"), frames: [d] });
    entry("heic-alpha-sticker", "sticker-alpha.heic", d);
  }
  {
    const d = patternRaw(1200, 900, { variant: 1 });
    const decoy = patternRaw(1200, 900, { variant: 3 });
    jobs.push({ out: path.join(dir, "multi.heic"), frames: [decoy, d, decoy], primary: 1 });
    entry("libheif-multi-primary-index", "multi.heic", d);
  }
  pillowHeif(jobs);

  // AVIF
  {
    const d = patternRaw(1600, 1200, { variant: 2 });
    ff([
      ...rawInput(d),
      "-frames:v",
      "1",
      "-c:v",
      "libaom-av1",
      "-still-picture",
      "1",
      "-crf",
      "20",
      "-pix_fmt",
      "yuv420p10le",
      "-colorspace",
      "bt709",
      "-color_primaries",
      "bt709",
      "-color_trc",
      "iec61966-2-1",
      path.join(dir, "android-10bit.avif"),
    ]);
    entry("avif-still-10bit", "android-10bit.avif", d);
  }
  {
    const d = patternRaw(640, 480);
    const second = patternRaw(640, 480, { variant: 2 });
    const list = path.join(scratch, "anim.txt");
    writeFileSync(
      list,
      "file '" +
        toPngFile(d) +
        "'\nduration 0.5\nfile '" +
        toPngFile(second) +
        "'\nduration 0.5\nfile '" +
        toPngFile(second) +
        "'\n",
    );
    ff([
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      list,
      "-c:v",
      "libaom-av1",
      "-crf",
      "20",
      "-pix_fmt",
      "yuv420p",
      "-f",
      "avif",
      path.join(dir, "animated.avif"),
    ]);
    entry("avif-animated-first-frame", "animated.avif", d);
    ff([
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      list,
      "-vf",
      "split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=none",
      "-loop",
      "0",
      path.join(dir, "animated.gif"),
    ]);
    entry("gif-animated-first-frame", "animated.gif", d, { via: "chooser" }, { tolerance: 16 });
    ff([
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      list,
      "-c:v",
      "libwebp_anim",
      "-quality",
      "90",
      "-loop",
      "0",
      path.join(dir, "animated.webp"),
    ]);
    entry("webp-animated-first-frame", "animated.webp", d);
  }
  // JPEG
  {
    const d = patternRaw(3024, 4032, { variant: 1 });
    write("iphone-compatible.jpg", withApp(jpeg(stored(d, 6)), [app1Exif(APPLE_EXIF(6))]));
    entry("jpeg-exif-orientation-6", "iphone-compatible.jpg", d);
  }
  {
    const d = patternRaw(4000, 3000);
    const base = jpeg(d);
    const gain = jpeg(
      transform(d, "scale=1000:750,hue=s=0,negate", "g", { width: 1000, height: 750 }),
      5,
    );
    const xmp =
      '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:hdrgm="http://ns.adobe.com/hdr-gain-map/1.0/" hdrgm:Version="1.0"/></rdf:RDF></x:xmpmeta>';
    const mpfFor = (baseLen) => {
      // MP header: TIFF (MM) with an MP Index IFD of version, count and two entries.
      const entries = Buffer.concat([
        u32(0x030000),
        u32(baseLen),
        u32(0),
        u16(0),
        u16(0),
        u32(0x000000),
        u32(gain.length),
        u32(baseLen - 0),
        u16(0),
        u16(0),
      ]);
      return entries;
    };
    // Build MPF with offsets relative to its TIFF header.
    const withXmp = withApp(base, [app1Xmp(xmp)]);
    const mpfLen = 2 + 2 + 4 + 8 + 2 + 3 * 12 + 4 + 32;
    const head = withXmp.length + mpfLen;
    const tiffStart = 2 + withXmp.subarray(2).indexOf(Buffer.from([0xff, 0xda])) >= 0 ? 0 : 0;
    const appStartInFile = 2; // MPF goes right after SOI
    const tiffOffsetInFile = appStartInFile + 4 + 4;
    const gainOffsetFromTiff = head - tiffOffsetInFile;
    const ifd = Buffer.concat([
      u16(3),
      u16(0xb000),
      u16(7),
      u32(4),
      str("0100"),
      u16(0xb001),
      u16(4),
      u32(1),
      u32(2),
      u16(0xb002),
      u16(7),
      u32(32),
      u32(8 + 2 + 36 + 4),
      u32(0),
    ]);
    const mpEntries = Buffer.concat([
      u32(0x030000),
      u32(head),
      u32(0),
      u16(0),
      u16(0),
      u32(0x000000),
      u32(gain.length),
      u32(gainOffsetFromTiff),
      u16(0),
      u16(0),
    ]);
    const mpf = app(
      0xe2,
      Buffer.concat([str("MPF\0"), str("MM"), u16(42), u32(8), ifd, mpEntries]),
    );
    if (mpf.length !== mpfLen)
      throw new Error(
        "MPF length " + mpf.length + " != " + mpfLen + " " + tiffStart + mpfFor(0).length,
      );
    write(
      "pixel-ultrahdr.jpg",
      Buffer.concat([withApp(withXmp, [mpf]), withApp(gain, [app1Xmp(xmp)])]),
    );
    entry("jpeg-ultra-hdr-gainmap", "pixel-ultrahdr.jpg", d);
  }
  {
    const d = patternRaw(4000, 3000, { variant: 3 });
    const mp4 = tinyMp4();
    const xmp =
      '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" xmlns:Container="http://ns.google.com/photos/1.0/container/" xmlns:Item="http://ns.google.com/photos/1.0/container/item/" GCamera:MotionPhoto="1" GCamera:MotionPhotoVersion="1" GCamera:MotionPhotoPresentationTimestampUs="0"><Container:Directory><rdf:Seq><rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary" Item:Length="0" Item:Padding="0"/></rdf:li><rdf:li rdf:parseType="Resource"><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="' +
      mp4.length +
      '" Item:Padding="0"/></rdf:li></rdf:Seq></Container:Directory></rdf:Description></rdf:RDF></x:xmpmeta>';
    write("PXL_motion.MP.jpg", Buffer.concat([withApp(jpeg(d), [app1Xmp(xmp)]), mp4]));
    entry("jpeg-motion-photo", "PXL_motion.MP.jpg", d);
  }
  {
    const d = patternRaw(3024, 4032, { variant: 2 });
    write(
      "IMG_0043.JPG",
      withApp(jpeg(stored(d, 6)), [
        app1Exif(APPLE_EXIF(6, "8A1F3C2E-5B7D-4E9A-9C21-0D6B3F4A1E56")),
      ]),
    );
    entry("live-photo-still-jpeg", "IMG_0043.JPG", d);
  }
  // Screenshots
  {
    const d = patternRaw(1179, 2556, { variant: 1 });
    toPng(d, path.join(dir, "screenshot-iphone.png"));
    entry(
      "png-screenshot-control",
      "screenshot-iphone.png",
      d,
      { via: "chooser" },
      { control: true },
    );
  }
}

function toPngFile(img) {
  const out = img.file.replace(/\.raw$/, ".png");
  toPng(img, out);
  return out;
}

function buildHoldout(dir) {
  const write = (name, bytes) => writeFileSync(path.join(dir, name), bytes);
  const entry = (id, file, display, open = { via: "chooser" }, extra = {}) =>
    add("holdout", {
      id,
      file,
      open,
      width: display.width,
      height: display.height,
      fingerprint: fingerprint(display),
      ...extra,
    });
  {
    const d = patternRaw(2268, 4032, { variant: 2 });
    write("portrait-stored.heic", appleHeic(d, { exif: APPLE_EXIF(1) }));
    entry("h-grid-stored-portrait", "portrait-stored.heic", d);
  }
  {
    const d = patternRaw(1280, 960, { variant: 1 });
    write(
      "rot90-flip.heic",
      appleHeic(d, { tile: 0, orientation: 7, irot: 1, imir: 1, thumbnail: false }),
    );
    entry("h-irot1-imir", "rot90-flip.heic", d, { via: "drop", type: "" });
  }
  {
    const d = patternRaw(2000, 1500, { variant: 3 });
    write("grid-10bit.heic", appleHeic(d, { tile: 256, bits: 10, thumbnail: true }));
    entry("h-grid-10bit-256", "grid-10bit.heic", d);
  }
  {
    const d = patternRaw(3000, 2000);
    write(
      "upside-down.heic",
      appleHeic(d, {
        orientation: 3,
        irot: 2,
        exif: APPLE_EXIF(3),
        trailer: box("mpvd", tinyMp4()),
      }),
    );
    entry("h-irot2-trailer", "upside-down.heic", d, {
      via: "drop",
      type: "application/octet-stream",
    });
  }
  const jobs = [];
  {
    const d = patternRaw(900, 1200, { variant: 2 });
    const decoy = patternRaw(900, 1200, { variant: 1 });
    jobs.push({ out: path.join(dir, "BURST.HEIF"), frames: [decoy, decoy, d], primary: 2 });
    entry("h-heif-primary-third", "BURST.HEIF", d);
  }
  {
    const d = patternRaw(1919, 1079, { variant: 1 });
    jobs.push({ out: path.join(dir, "odd-10bit.heic"), frames: [d], bits: 10 });
    entry("h-odd-10bit", "odd-10bit.heic", d);
  }
  pillowHeif(jobs);
  {
    const d = patternRaw(4032, 3024, { variant: 3 });
    write("rotated-8.jpg", withApp(jpeg(stored(d, 8)), [app1Exif(APPLE_EXIF(8))]));
    entry("h-jpeg-orientation-8", "rotated-8.jpg", d);
  }
  {
    const d = patternRaw(480, 640, { variant: 1 });
    const second = patternRaw(480, 640, { variant: 3 });
    const list = path.join(scratch, "anim-h.txt");
    writeFileSync(
      list,
      "file '" +
        toPngFile(d) +
        "'\nduration 0.3\nfile '" +
        toPngFile(second) +
        "'\nduration 0.3\nfile '" +
        toPngFile(second) +
        "'\n",
    );
    ff([
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      list,
      "-c:v",
      "libwebp_anim",
      "-lossless",
      "1",
      "-loop",
      "0",
      path.join(dir, "lossless-anim.webp"),
    ]);
    entry("h-webp-animated-lossless", "lossless-anim.webp", d);
    ff([
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      list,
      "-c:v",
      "libaom-av1",
      "-crf",
      "24",
      "-pix_fmt",
      "yuv420p",
      "-f",
      "avif",
      path.join(dir, "anim-portrait.avif"),
    ]);
    entry("h-avif-animated-portrait", "anim-portrait.avif", d);
  }
}

for (const name of set === "all" ? ["main", "holdout"] : [set]) {
  const dir = path.join(here, "fixtures", name === "main" ? "formats" : "formats-holdout");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  if (name === "main") buildMain(dir);
  else buildHoldout(dir);
  writeFileSync(
    path.join(dir, "manifest.json"),
    JSON.stringify({ fingerprintSize: FP, cases: cases[name] }, null, 1) + "\n",
  );
  console.warn(name + ": " + cases[name].length + " cases in " + path.relative(process.cwd(), dir));
}
