/**
 * CMYK to Display P3 through a CMYK ICC profile's device-to-PCS lookup table, the way LittleCMS
 * evaluates it with the relative colorimetric intent: `A2B1` (or `A2B0` when there is none),
 * tetrahedral interpolation over magenta, yellow and black at the two nearest cyan planes, then
 * PCS (CIELAB or XYZ, D50) to Display P3, clipped to its gamut. Browsers can't be relied on for
 * this: Chrome folds black into the other inks before it applies the profile.
 */

/** Ink amounts in, 4 bytes a pixel (0 is no ink); Display P3 RGBA out, opaque. */
export type CmykConverter = (ink: Uint8Array, rgba: Uint8ClampedArray) => void;

type Curve = (v: number) => number;

/** A CLUT: `grid` points along each input, first input slowest, `outputs` values a point. */
type Clut = {
  readonly grid: readonly number[];
  readonly outputs: number;
  readonly table: Float64Array;
};

/** What follows the CLUT: per-channel curves, or (in \`mAB \`) curves, a matrix and curves. */
type Output = (v: readonly number[]) => number[];

/** The device-to-PCS pipeline: input curves, CLUT, then the output stage (all in 0..1). */
type Pipeline = {
  readonly input: readonly Curve[];
  readonly clut: Clut;
  readonly output: Output;
  readonly pcs: "lab-v2" | "lab-v4" | "xyz";
};

function perChannel(curves: readonly Curve[]): Output {
  return (v) => v.map((x, i) => curves[i]!(x));
}

const D50 = [0.9642, 1, 0.8249] as const;
const BRADFORD = [
  [0.8951, 0.2664, -0.1614],
  [-0.7502, 1.7135, 0.0367],
  [0.0389, -0.0685, 1.0296],
] as const;
const P3_PRIMARIES = [
  [0.68, 0.32],
  [0.265, 0.69],
  [0.15, 0.06],
] as const;
const D65_XY = [0.3127, 0.329] as const;
/** Distinct pixels remembered before the cache starts over. */
const CACHE_LIMIT = 1 << 20;

type Matrix = readonly (readonly number[])[];

function ascii(bytes: Uint8Array, at: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(at, at + length));
}

function multiply(a: Matrix, b: Matrix): number[][] {
  return a.map((row) => b[0]!.map((_, j) => row.reduce((sum, v, k) => sum + v * b[k]![j]!, 0)));
}

function apply(m: Matrix, v: readonly number[]): number[] {
  return m.map((row) => row.reduce((sum, x, k) => sum + x * v[k]!, 0));
}

function invert(m: Matrix): number[][] {
  const at = (r: number, c: number): number => m[r]![c]!;
  const [a, b, c, d, e, f, g, h, i] = [
    at(0, 0),
    at(0, 1),
    at(0, 2),
    at(1, 0),
    at(1, 1),
    at(1, 2),
    at(2, 0),
    at(2, 1),
    at(2, 2),
  ];
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [
    [(e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det],
    [(f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det],
    [(d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det],
  ];
}

function xyToXyz(x: number, y: number): number[] {
  return [x / y, 1, (1 - x - y) / y];
}

/** XYZ (D50) to linear Display P3, through P3's colorants adapted to D50 with Bradford. */
const XYZ_TO_P3 = (() => {
  const columns = P3_PRIMARIES.map(([x, y]) => xyToXyz(x, y));
  const rgbToXyz = [0, 1, 2].map((i) => columns.map((column) => column[i]!));
  const white = xyToXyz(D65_XY[0], D65_XY[1]);
  const scale = apply(invert(rgbToXyz), white);
  const scaled = rgbToXyz.map((row) => row.map((v, j) => v * scale[j]!));
  const source = apply(BRADFORD, white);
  const target = apply(BRADFORD, D50);
  const cone = [0, 1, 2].map((i) => [0, 1, 2].map((j) => (i === j ? target[i]! / source[i]! : 0)));
  const adapt = multiply(invert(BRADFORD), multiply(cone, BRADFORD));
  return invert(multiply(adapt, scaled));
})();

function encodeSrgb(linear: number): number {
  const v = Math.min(1, Math.max(0, linear));
  return v <= 0.003_130_8 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055;
}

function finv(t: number): number {
  return t > 6 / 29 ? t ** 3 : 3 * (6 / 29) ** 2 * (t - 4 / 29);
}

function labToXyz(l: number, a: number, b: number): number[] {
  const fy = (l + 16) / 116;
  return [D50[0] * finv(fy + a / 500), D50[1] * finv(fy), D50[2] * finv(fy - b / 200)];
}

/** PCS values (0..1 as the table encodes them) to clipped, encoded Display P3. */
function pcsToP3(pcs: Pipeline["pcs"], v: readonly number[]): number[] {
  let xyz: number[];
  switch (pcs) {
    case "lab-v4":
      xyz = labToXyz(v[0]! * 100, v[1]! * 255 - 128, v[2]! * 255 - 128);
      break;
    case "lab-v2": {
      const s = 65_535 / 65_280;
      xyz = labToXyz(v[0]! * s * 100, v[1]! * s * 255 - 128, v[2]! * s * 255 - 128);
      break;
    }
    case "xyz":
      xyz = v.map((x) => (x * 65_535) / 32_768);
      break;
    default: {
      const _exhaustive: never = pcs;
      return _exhaustive;
    }
  }
  return apply(XYZ_TO_P3, xyz).map(encodeSrgb);
}

/** A 1D table over 0..1, linearly interpolated. */
function tableCurve(values: readonly number[]): Curve {
  if (values.length < 2) return (v) => v;
  const last = values.length - 1;
  return (v) => {
    const x = Math.min(1, Math.max(0, v)) * last;
    const i = Math.min(last - 1, Math.floor(x));
    return values[i]! + (values[i + 1]! - values[i]!) * (x - i);
  };
}

/** An ICC `curv` or `para` element at `at`, and the bytes it takes. */
function readCurve(bytes: Uint8Array, data: DataView, at: number): [Curve, number] | null {
  if (at + 12 > bytes.length) return null;
  const type = ascii(bytes, at, 4);
  if (type === "curv") {
    const count = data.getUint32(at + 8);
    if (at + 12 + count * 2 > bytes.length) return null;
    const length = 12 + count * 2;
    if (count === 0) return [(v) => v, length];
    if (count === 1) {
      const gamma = data.getUint16(at + 12) / 256;
      return [(v) => Math.max(0, v) ** gamma, length];
    }
    const values = Array.from(
      { length: count },
      (_, i) => data.getUint16(at + 12 + i * 2) / 65_535,
    );
    return [tableCurve(values), length];
  }
  if (type === "para") {
    const kind = data.getUint16(at + 8);
    const counts = [1, 3, 4, 5, 7];
    const count = counts[kind];
    if (count === undefined || at + 12 + count * 4 > bytes.length) return null;
    const p = Array.from({ length: count }, (_, i) => data.getInt32(at + 12 + i * 4) / 65_536);
    const [g = 1, a = 1, b = 0, c = 0, d = 0, e = 0, f = 0] = p;
    const curve: Curve = [
      (x: number) => Math.max(0, x) ** g,
      (x: number) => (x >= -b / a ? Math.max(0, a * x + b) ** g : 0),
      (x: number) => (x >= -b / a ? Math.max(0, a * x + b) ** g + c : c),
      (x: number) => (x >= d ? Math.max(0, a * x + b) ** g : c * x),
      (x: number) => (x >= d ? Math.max(0, a * x + b) ** g + e : c * x + f),
    ][kind]!;
    return [curve, 12 + count * 4];
  }
  return null;
}

function readCurves(bytes: Uint8Array, data: DataView, at: number, count: number): Curve[] | null {
  const curves: Curve[] = [];
  for (let i = 0; i < count; i++) {
    const read = readCurve(bytes, data, at);
    if (read === null) return null;
    curves.push(read[0]);
    at += read[1] + (-read[1] & 3);
  }
  return curves;
}

function clutSize(grid: readonly number[], outputs: number): number {
  return grid.reduce((size, points) => size * points, outputs);
}

/** `mft1` and `mft2`: input tables, CLUT, output tables; the matrix applies only to XYZ input. */
function readLut(bytes: Uint8Array, data: DataView, at: number, pcs: string): Pipeline | null {
  const wide = ascii(bytes, at, 4) === "mft2";
  const inputs = bytes[at + 8]!;
  const outputs = bytes[at + 9]!;
  const points = bytes[at + 10]!;
  if (inputs !== 4 || outputs !== 3 || points < 2) return null;
  const sample = wide ? 2 : 1;
  const max = wide ? 65_535 : 255;
  const inEntries = wide ? data.getUint16(at + 48) : 256;
  const outEntries = wide ? data.getUint16(at + 50) : 256;
  let p = at + (wide ? 52 : 48);
  const grid = [points, points, points, points];
  const clutCount = clutSize(grid, outputs);
  const end = p + (inputs * inEntries + clutCount + outputs * outEntries) * sample;
  if (inEntries < 2 || outEntries < 2 || end > bytes.length) return null;
  const read = (i: number): number => (wide ? data.getUint16(i) : bytes[i]!) / max;
  const tables = (count: number, entries: number): Curve[] =>
    Array.from({ length: count }, () => {
      const values = Array.from({ length: entries }, (_, i) => read(p + i * sample));
      p += entries * sample;
      return tableCurve(values);
    });
  const input = tables(inputs, inEntries);
  const table = new Float64Array(clutCount);
  for (let i = 0; i < clutCount; i++) table[i] = read(p + i * sample);
  p += clutCount * sample;
  const output = perChannel(tables(outputs, outEntries));
  const space = pcs === "XYZ " ? "xyz" : wide ? "lab-v2" : "lab-v4";
  return { input, clut: { grid, outputs, table }, output, pcs: space };
}

/** `mAB `: A curves, CLUT, M curves, matrix, B curves. */
function readLutAToB(bytes: Uint8Array, data: DataView, at: number, pcs: string): Pipeline | null {
  const inputs = bytes[at + 8]!;
  const outputs = bytes[at + 9]!;
  if (inputs !== 4 || outputs !== 3) return null;
  const [bAt, matrixAt, mAt, clutAt, aAt] = [12, 16, 20, 24, 28].map((o) => data.getUint32(at + o));
  if (clutAt === 0 || aAt === 0 || bAt === 0) return null;
  const a = readCurves(bytes, data, at + aAt!, inputs);
  const b = readCurves(bytes, data, at + bAt!, outputs);
  const clutStart = at + clutAt!;
  if (a === null || b === null || clutStart + 20 > bytes.length) return null;
  const grid = Array.from(bytes.subarray(clutStart, clutStart + inputs));
  const precision = bytes[clutStart + 16]!;
  const count = clutSize(grid, outputs);
  if (grid.some((g) => g < 2) || (precision !== 1 && precision !== 2)) return null;
  if (clutStart + 20 + count * precision > bytes.length) return null;
  const table = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    table[i] =
      precision === 2
        ? data.getUint16(clutStart + 20 + i * 2) / 65_535
        : bytes[clutStart + 20 + i]! / 255;
  }
  const space = pcs === "XYZ " ? "xyz" : "lab-v4";
  if (mAt === 0 || matrixAt === 0)
    return { input: a, clut: { grid, outputs, table }, output: perChannel(b), pcs: space };
  const m = readCurves(bytes, data, at + mAt!, outputs);
  const mo = at + matrixAt!;
  if (m === null || mo + 48 > bytes.length) return null;
  const e = Array.from({ length: 12 }, (_, i) => data.getInt32(mo + i * 4) / 65_536);
  const output: Output = (v) => {
    const x = v.map((c, i) => m[i]!(c));
    return [0, 1, 2].map((r) =>
      b[r]!(e[r * 3]! * x[0]! + e[r * 3 + 1]! * x[1]! + e[r * 3 + 2]! * x[2]! + e[9 + r]!),
    );
  };
  return { input: a, clut: { grid, outputs, table }, output, pcs: space };
}

/** Tetrahedral interpolation over the last three inputs within one plane of the first. */
function tetrahedral(
  clut: Clut,
  base: number,
  x: number,
  y: number,
  z: number,
  out: number[],
): void {
  const { grid, outputs, table } = clut;
  const [gx, gy, gz] = [grid[1]! - 1, grid[2]! - 1, grid[3]! - 1];
  const strideZ = outputs;
  const strideY = strideZ * grid[3]!;
  const strideX = strideY * grid[2]!;
  const px = x * gx;
  const py = y * gy;
  const pz = z * gz;
  const x0 = Math.min(Math.floor(px), gx);
  const y0 = Math.min(Math.floor(py), gy);
  const z0 = Math.min(Math.floor(pz), gz);
  const rx = px - x0;
  const ry = py - y0;
  const rz = pz - z0;
  const X0 = x0 * strideX;
  const Y0 = y0 * strideY;
  const Z0 = z0 * strideZ;
  const X1 = X0 + (x >= 1 ? 0 : strideX);
  const Y1 = Y0 + (y >= 1 ? 0 : strideY);
  const Z1 = Z0 + (z >= 1 ? 0 : strideZ);
  for (let o = 0; o < outputs; o++) {
    const d = (xi: number, yi: number, zi: number): number => table[base + xi + yi + zi + o]!;
    const c0 = d(X0, Y0, Z0);
    let c1 = 0;
    let c2 = 0;
    let c3 = 0;
    if (rx >= ry && ry >= rz) {
      c1 = d(X1, Y0, Z0) - c0;
      c2 = d(X1, Y1, Z0) - d(X1, Y0, Z0);
      c3 = d(X1, Y1, Z1) - d(X1, Y1, Z0);
    } else if (rx >= rz && rz >= ry) {
      c1 = d(X1, Y0, Z0) - c0;
      c2 = d(X1, Y1, Z1) - d(X1, Y0, Z1);
      c3 = d(X1, Y0, Z1) - d(X1, Y0, Z0);
    } else if (rz >= rx && rx >= ry) {
      c1 = d(X1, Y0, Z1) - d(X0, Y0, Z1);
      c2 = d(X1, Y1, Z1) - d(X1, Y0, Z1);
      c3 = d(X0, Y0, Z1) - c0;
    } else if (ry >= rx && rx >= rz) {
      c1 = d(X1, Y1, Z0) - d(X0, Y1, Z0);
      c2 = d(X0, Y1, Z0) - c0;
      c3 = d(X1, Y1, Z1) - d(X1, Y1, Z0);
    } else if (ry >= rz && rz >= rx) {
      c1 = d(X1, Y1, Z1) - d(X0, Y1, Z1);
      c2 = d(X0, Y1, Z0) - c0;
      c3 = d(X0, Y1, Z1) - d(X0, Y1, Z0);
    } else if (rz >= ry && ry >= rx) {
      c1 = d(X1, Y1, Z1) - d(X0, Y1, Z1);
      c2 = d(X0, Y1, Z1) - d(X0, Y0, Z1);
      c3 = d(X0, Y0, Z1) - c0;
    }
    out[o] = c0 + c1 * rx + c2 * ry + c3 * rz;
  }
}

/** The CLUT at `v` (four inputs in 0..1): linear in the first input, tetrahedral in the rest. */
function evaluate(clut: Clut, v: readonly number[]): number[] {
  const g0 = clut.grid[0]! - 1;
  const stride = clut.table.length / clut.grid[0]!;
  const p = Math.min(1, Math.max(0, v[0]!)) * g0;
  const k0 = Math.min(Math.floor(p), g0);
  const rest = p - k0;
  const K0 = k0 * stride;
  const K1 = K0 + (v[0]! >= 1 ? 0 : stride);
  const [x, y, z] = [v[1]!, v[2]!, v[3]!].map((c) => Math.min(1, Math.max(0, c))) as [
    number,
    number,
    number,
  ];
  const low = [0, 0, 0];
  const high = [0, 0, 0];
  tetrahedral(clut, K0, x, y, z, low);
  tetrahedral(clut, K1, x, y, z, high);
  return low.map((l, i) => l + (high[i]! - l) * rest);
}

function readPipeline(profile: Uint8Array): Pipeline | null {
  if (!isCmykProfile(profile)) return null;
  const pcs = ascii(profile, 20, 4);
  if (pcs !== "Lab " && pcs !== "XYZ ") return null;
  const data = new DataView(profile.buffer, profile.byteOffset, profile.byteLength);
  const count = data.getUint32(128);
  const tags = new Map<string, number>();
  for (let i = 0; i < count; i++) {
    const entry = 132 + i * 12;
    if (entry + 12 > profile.length) return null;
    tags.set(ascii(profile, entry, 4), data.getUint32(entry + 4));
  }
  const at = tags.get("A2B1") ?? tags.get("A2B0");
  if (at === undefined || at + 52 > profile.length) return null;
  switch (ascii(profile, at, 4)) {
    case "mft1":
    case "mft2":
      return readLut(profile, data, at, pcs);
    case "mAB ":
      return readLutAToB(profile, data, at, pcs);
    default:
      return null;
  }
}

/** True for a profile whose device space is CMYK. */
export function isCmykProfile(profile: Uint8Array): boolean {
  return profile.length >= 132 && ascii(profile, 16, 4) === "CMYK";
}

/** A converter for `profile`, or null when it isn't a CMYK profile with a table this can read. */
export function cmykToDisplayP3(profile: Uint8Array): CmykConverter | null {
  let pipeline: Pipeline | null;
  try {
    pipeline = readPipeline(profile);
  } catch {
    return null;
  }
  if (pipeline === null) return null;
  const { input, clut, output, pcs } = pipeline;
  const cache = new Map<number, number>();
  const convert = (key: number): number => {
    const ink = [key >>> 24, (key >>> 16) & 255, (key >>> 8) & 255, key & 255].map((v, i) =>
      input[i]!(v / 255),
    );
    const pcsValues = output(evaluate(clut, ink));
    const [r, g, b] = pcsToP3(pcs, pcsValues).map((v) => Math.round(v * 255));
    return (r! << 16) | (g! << 8) | b!;
  };
  return (ink, rgba) => {
    for (let i = 0, o = 0; i + 3 < ink.length; i += 4, o += 4) {
      const key = ((ink[i]! << 24) | (ink[i + 1]! << 16) | (ink[i + 2]! << 8) | ink[i + 3]!) >>> 0;
      let rgb = cache.get(key);
      if (rgb === undefined) {
        if (cache.size >= CACHE_LIMIT) cache.clear();
        rgb = convert(key);
        cache.set(key, rgb);
      }
      rgba[o] = rgb >>> 16;
      rgba[o + 1] = (rgb >>> 8) & 255;
      rgba[o + 2] = rgb & 255;
      rgba[o + 3] = 255;
    }
  };
}
