/**
 * Colour math for the true-color bench: ICC matrix/TRC profiles, the colour tags of PNG, JPEG and
 * WebP files, CIELAB (D50) and CIEDE2000. Written from the ICC.1 and PNG specifications so the
 * scorer reads the editor's output with code of its own, not the browser's colour engine.
 */
import { inflateSync } from "node:zlib";

/** The ICC profile connection space white (D50), as profiles encode it. */
export const D50 = [0.9642, 1, 0.8249];

const BRADFORD = [
  [0.8951, 0.2664, -0.1614],
  [-0.7502, 1.7135, 0.0367],
  [0.0389, -0.0685, 1.0296],
];

export function matVec(m, v) {
  return m.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2]);
}

function matMul(a, b) {
  return a.map((row) => [0, 1, 2].map((j) => row[0] * b[0][j] + row[1] * b[1][j] + row[2] * b[2][j]));
}

function matInv(m) {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [
    [(e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det],
    [(f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det],
    [(d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det],
  ];
}

const xyToXyz = ([x, y]) => [x / y, 1, (1 - x - y) / y];

/** RGB to XYZ, adapted to D50 with Bradford: what an ICC profile's colorant tags hold. */
export function colorantMatrix(primaries, white) {
  const cols = primaries.map(xyToXyz);
  const m = [0, 1, 2].map((i) => cols.map((c) => c[i]));
  const w = xyToXyz(white);
  const s = matVec(matInv(m), w);
  const scaled = m.map((row) => row.map((v, j) => v * s[j]));
  const src = matVec(BRADFORD, w);
  const dst = matVec(BRADFORD, D50);
  const diag = [0, 1, 2].map((i) => [0, 1, 2].map((j) => (i === j ? dst[i] / src[i] : 0)));
  return matMul(matMul(matInv(BRADFORD), matMul(diag, BRADFORD)), scaled);
}

/** The IEC 61966-2.1 curve, as an ICC parametric curve of type 3. */
const SRGB_CURVE = { type: "para", fn: 3, p: [2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045] };

const D65 = [0.3127, 0.329];

/** Standard spaces the scorer knows without a profile: untagged files and canvas colour spaces. */
export const SPACES = {
  srgb: {
    name: "sRGB (untagged)",
    matrix: colorantMatrix(
      [
        [0.64, 0.33],
        [0.3, 0.6],
        [0.15, 0.06],
      ],
      D65,
    ),
    curves: [SRGB_CURVE, SRGB_CURVE, SRGB_CURVE],
  },
  "display-p3": {
    name: "Display P3 (canvas)",
    matrix: colorantMatrix(
      [
        [0.68, 0.32],
        [0.265, 0.69],
        [0.15, 0.06],
      ],
      D65,
    ),
    curves: [SRGB_CURVE, SRGB_CURVE, SRGB_CURVE],
  },
};

// ---------------------------------------------------------------------------
// ICC profiles

const ascii = (b, at, n) => b.toString("latin1", at, at + n);
const s15 = (b, at) => b.readInt32BE(at) / 65536;

function parseCurve(b, at) {
  const type = ascii(b, at, 4);
  if (type === "curv") {
    const n = b.readUInt32BE(at + 8);
    if (n === 0) return { type: "gamma", g: 1 };
    if (n === 1) return { type: "gamma", g: b.readUInt16BE(at + 12) / 256 };
    const table = [];
    for (let i = 0; i < n; i++) table.push(b.readUInt16BE(at + 12 + 2 * i) / 65535);
    return { type: "table", table };
  }
  if (type === "para") {
    const fn = b.readUInt16BE(at + 8);
    const count = [1, 3, 4, 5, 7][fn];
    if (count === undefined) throw new Error("para curve type " + fn);
    const p = [];
    for (let i = 0; i < count; i++) p.push(s15(b, at + 12 + 4 * i));
    return { type: "para", fn, p };
  }
  throw new Error("curve type " + JSON.stringify(type));
}

/** Evaluates a tone curve (encoded 0..1 to linear), per ICC.1 10.6 and 10.18. */
export function evalCurve(curve, x) {
  if (curve.type === "gamma") return Math.pow(Math.max(0, x), curve.g);
  if (curve.type === "table") {
    const t = curve.table;
    const pos = Math.min(1, Math.max(0, x)) * (t.length - 1);
    const i = Math.min(t.length - 2, Math.floor(pos));
    return t[i] + (t[i + 1] - t[i]) * (pos - i);
  }
  const [g, a = 1, b = 0, c = 0, d = 0, e = 0, f = 0] = curve.p;
  switch (curve.fn) {
    case 0:
      return Math.pow(Math.max(0, x), g);
    case 1:
      return x >= -b / a ? Math.pow(Math.max(0, a * x + b), g) : 0;
    case 2:
      return x >= -b / a ? Math.pow(Math.max(0, a * x + b), g) + c : c;
    case 3:
      return x >= d ? Math.pow(Math.max(0, a * x + b), g) : c * x;
    case 4:
      return x >= d ? Math.pow(Math.max(0, a * x + b), g) + e : c * x + f;
    default:
      throw new Error("para curve type " + curve.fn);
  }
}

/**
 * A parsed ICC profile. Matrix/TRC RGB profiles convert; any other kind (LUT based, CMYK, grey)
 * is described but has no matrix, and the scorer refuses an export tagged with one.
 */
export function parseIcc(input) {
  const b = Buffer.from(input);
  if (b.length < 132 || ascii(b, 36, 4) !== "acsp") throw new Error("not an ICC profile");
  const space = ascii(b, 16, 4);
  const pcs = ascii(b, 20, 4);
  const version = b[8];
  const tags = new Map();
  const count = b.readUInt32BE(128);
  for (let i = 0; i < count; i++) {
    const at = 132 + 12 * i;
    tags.set(ascii(b, at, 4), { offset: b.readUInt32BE(at + 4), size: b.readUInt32BE(at + 8) });
  }
  const text = (sig) => {
    const tag = tags.get(sig);
    if (tag === undefined) return null;
    const type = ascii(b, tag.offset, 4);
    if (type === "desc") return ascii(b, tag.offset + 12, b.readUInt32BE(tag.offset + 8)).replace(/\0.*$/s, "");
    if (type === "mluc") {
      const len = b.readUInt32BE(tag.offset + 20);
      const off = b.readUInt32BE(tag.offset + 24);
      return b.subarray(tag.offset + off, tag.offset + off + len).swap16().toString("utf16le");
    }
    return null;
  };
  const description = text("desc");
  const base = { space, pcs, version, description, bytes: b.length };
  const needed = ["rXYZ", "gXYZ", "bXYZ", "rTRC", "gTRC", "bTRC"];
  const hasLut = ["A2B0", "A2B1", "A2B2"].some((sig) => tags.has(sig));
  if (space !== "RGB " || pcs !== "XYZ " || hasLut || !needed.every((sig) => tags.has(sig)))
    return { ...base, kind: "other" };
  const xyz = (sig) => {
    const at = tags.get(sig).offset;
    if (ascii(b, at, 4) !== "XYZ ") throw new Error(sig + " is not an XYZ tag");
    return [s15(b, at + 8), s15(b, at + 12), s15(b, at + 16)];
  };
  const [r, g, bl] = ["rXYZ", "gXYZ", "bXYZ"].map(xyz);
  const matrix = [0, 1, 2].map((i) => [r[i], g[i], bl[i]]);
  const curves = ["rTRC", "gTRC", "bTRC"].map((sig) => parseCurve(b, tags.get(sig).offset));
  return { ...base, kind: "matrix-trc", matrix, curves };
}

/** CIELAB (D50) of encoded values 0..1 in a matrix/TRC space. */
export function toLab(space, rgb) {
  const linear = rgb.map((v, i) => evalCurve(space.curves[i], v));
  return xyzToLab(matVec(space.matrix, linear));
}

export function xyzToLab(xyz) {
  const f = (t) => (t > (6 / 29) ** 3 ? Math.cbrt(t) : t / (3 * (6 / 29) ** 2) + 4 / 29);
  const [fx, fy, fz] = xyz.map((v, i) => f(v / D50[i]));
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

/** CIEDE2000 (Sharma, Wu and Dalal 2005), kL = kC = kH = 1. */
export function deltaE2000([L1, a1, b1], [L2, a2, b2]) {
  const rad = Math.PI / 180;
  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cbar = (C1 + C2) / 2;
  const G = 0.5 * (1 - Math.sqrt(Cbar ** 7 / (Cbar ** 7 + 25 ** 7)));
  const a1p = (1 + G) * a1;
  const a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1);
  const C2p = Math.hypot(a2p, b2);
  const hue = (b, a) => {
    if (a === 0 && b === 0) return 0;
    const h = Math.atan2(b, a) / rad;
    return h < 0 ? h + 360 : h;
  };
  const h1p = hue(b1, a1p);
  const h2p = hue(b2, a2p);
  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  let dhp = 0;
  if (C1p * C2p !== 0) {
    dhp = h2p - h1p;
    if (dhp > 180) dhp -= 360;
    else if (dhp < -180) dhp += 360;
  }
  const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp / 2) * rad);
  const Lbp = (L1 + L2) / 2;
  const Cbp = (C1p + C2p) / 2;
  let hbp = h1p + h2p;
  if (C1p * C2p !== 0) {
    if (Math.abs(h1p - h2p) <= 180) hbp = (h1p + h2p) / 2;
    else hbp = h1p + h2p < 360 ? (h1p + h2p + 360) / 2 : (h1p + h2p - 360) / 2;
  }
  const T =
    1 -
    0.17 * Math.cos((hbp - 30) * rad) +
    0.24 * Math.cos(2 * hbp * rad) +
    0.32 * Math.cos((3 * hbp + 6) * rad) -
    0.2 * Math.cos((4 * hbp - 63) * rad);
  const dTheta = 30 * Math.exp(-(((hbp - 275) / 25) ** 2));
  const Rc = 2 * Math.sqrt(Cbp ** 7 / (Cbp ** 7 + 25 ** 7));
  const Sl = 1 + (0.015 * (Lbp - 50) ** 2) / Math.sqrt(20 + (Lbp - 50) ** 2);
  const Sc = 1 + 0.045 * Cbp;
  const Sh = 1 + 0.015 * Cbp * T;
  const Rt = -Math.sin(2 * dTheta * rad) * Rc;
  return Math.sqrt(
    (dLp / Sl) ** 2 + (dCp / Sc) ** 2 + (dHp / Sh) ** 2 + Rt * (dCp / Sc) * (dHp / Sh),
  );
}

// ---------------------------------------------------------------------------
// Colour tags of encoded files

/**
 * What decides how a viewer reads a file's colours: its format, an embedded ICC profile, and any
 * other colour chunk or marker (PNG sRGB, gAMA, cHRM, cICP; a JPEG's Adobe CMYK transform).
 */
export function colourTags(input) {
  const b = Buffer.from(input);
  const tags = { format: "unknown", icc: null, other: [] };
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    tags.format = "png";
    for (let at = 8; at + 8 <= b.length; ) {
      const len = b.readUInt32BE(at);
      const type = ascii(b, at + 4, 4);
      const data = b.subarray(at + 8, at + 8 + len);
      if (type === "IHDR") tags.depth = data[8];
      if (type === "iCCP") {
        const nul = data.indexOf(0);
        tags.icc = inflateSync(data.subarray(nul + 2));
      } else if (["sRGB", "gAMA", "cHRM", "cICP", "mDCV", "cLLI"].includes(type)) {
        tags.other.push(type);
      }
      if (type === "IEND") break;
      at += 12 + len;
    }
  } else if (b[0] === 0xff && b[1] === 0xd8) {
    tags.format = "jpeg";
    const parts = [];
    for (let at = 2; at + 4 <= b.length && b[at] === 0xff; ) {
      const marker = b[at + 1];
      if (marker === 0xff) {
        at++;
        continue;
      }
      if (marker === 0xda || marker === 0xd9) break;
      const len = b.readUInt16BE(at + 2);
      if (marker === 0xe2 && ascii(b, at + 4, 12) === "ICC_PROFILE\0")
        parts.push({ seq: b[at + 16], data: b.subarray(at + 18, at + 2 + len) });
      if (marker === 0xee && ascii(b, at + 4, 5) === "Adobe") tags.other.push("Adobe");
      if ([0xc0, 0xc1, 0xc2].includes(marker)) tags.components = b[at + 9];
      at += 2 + len;
    }
    if (parts.length > 0)
      tags.icc = Buffer.concat(parts.toSorted((x, y) => x.seq - y.seq).map((p) => p.data));
  } else if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") {
    tags.format = "webp";
    for (let at = 12; at + 8 <= b.length; ) {
      const type = ascii(b, at, 4);
      const size = b.readUInt32LE(at + 4);
      if (type === "ICCP") tags.icc = b.subarray(at + 8, at + 8 + size);
      at += 8 + size + (size & 1);
    }
  }
  return tags;
}

/**
 * The space a colour-managed viewer reads an exported file in, or an error saying why the scorer
 * can't trust any reading of it. An untagged PNG, JPEG or WebP is sRGB; an sRGB chunk is sRGB; an
 * embedded matrix/TRC RGB profile is that profile. gAMA, cHRM and cICP without a profile, CMYK and
 * LUT-based profiles are read differently by different viewers, so they are refused.
 */
export function exportSpace(input) {
  const tags = colourTags(input);
  if (tags.format === "unknown") return { error: "not a PNG, JPEG or WebP" };
  if (tags.format === "jpeg" && tags.components !== undefined && tags.components !== 3)
    return { error: "JPEG with " + tags.components + " components" };
  const loose = tags.other.filter((t) => t !== "sRGB" && t !== "Adobe");
  if (tags.icc !== null) {
    if (loose.length > 0) return { error: "profile plus " + loose.join(", ") };
    const profile = parseIcc(tags.icc);
    if (profile.kind !== "matrix-trc")
      return { error: "embedded " + profile.space.trim() + " profile that is not matrix/TRC RGB" };
    return { space: profile, label: "ICC " + JSON.stringify(profile.description ?? "?"), tags };
  }
  if (loose.length > 0) return { error: "colour chunks without a profile: " + loose.join(", ") };
  return { space: SPACES.srgb, label: tags.other.includes("sRGB") ? "sRGB chunk" : "untagged", tags };
}
