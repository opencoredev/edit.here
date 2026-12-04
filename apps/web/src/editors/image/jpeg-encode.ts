/**
 * A baseline JPEG encoder that takes the picture a few rows at a time, so an export far larger
 * than any canvas the browser allows can still be written as one JPEG. It writes what canvas
 * encoders write at the same quality: 4:2:0 YCbCr with the standard tables scaled as libjpeg
 * scales them, and nothing but a JFIF header besides the picture.
 */
import type { RgbaPixels } from "./png-encode";

type Bytes = Uint8Array<ArrayBuffer>;

/** Natural (row-major) coefficient index to its zigzag position. */
const ZIGZAG = [
  0, 1, 5, 6, 14, 15, 27, 28, 2, 4, 7, 13, 16, 26, 29, 42, 3, 8, 12, 17, 25, 30, 41, 43, 9, 11, 18,
  24, 31, 40, 44, 53, 10, 19, 23, 32, 39, 45, 52, 54, 20, 22, 33, 38, 46, 51, 55, 60, 21, 34, 37,
  47, 50, 56, 59, 61, 35, 36, 48, 49, 57, 58, 62, 63,
];

const LUMA_QUANT = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113,
  92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];
const CHROMA_QUANT = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99,
  47, 66, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
];

/** The standard Huffman tables (ITU T.81 Annex K): code counts by length 1..16, then values. */
type HuffmanSpec = { readonly counts: readonly number[]; readonly values: readonly number[] };

const DC_VALUES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const LUMA_DC: HuffmanSpec = {
  counts: [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0],
  values: DC_VALUES,
};
const CHROMA_DC: HuffmanSpec = {
  counts: [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0],
  values: DC_VALUES,
};
const LUMA_AC: HuffmanSpec = {
  counts: [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d],
  values: [
    0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
    0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
    0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
    0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
    0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
    0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
    0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
    0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
    0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
    0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
    0xf9, 0xfa,
  ],
};
const CHROMA_AC: HuffmanSpec = {
  counts: [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77],
  values: [
    0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
    0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
    0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
    0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
    0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
    0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
    0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
    0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
    0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
    0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
    0xf9, 0xfa,
  ],
};

/** A Huffman table as codes and their lengths, by symbol. */
type HuffmanCodes = { readonly code: Uint16Array; readonly length: Uint8Array };

function huffmanCodes(spec: HuffmanSpec): HuffmanCodes {
  const code = new Uint16Array(256);
  const length = new Uint8Array(256);
  let next = 0;
  let at = 0;
  spec.counts.forEach((count, i) => {
    for (let j = 0; j < count; j++) {
      const symbol = spec.values[at]!;
      code[symbol] = next;
      length[symbol] = i + 1;
      next += 1;
      at += 1;
    }
    next *= 2;
  });
  return { code, length };
}

const CODES = {
  lumaDc: huffmanCodes(LUMA_DC),
  lumaAc: huffmanCodes(LUMA_AC),
  chromaDc: huffmanCodes(CHROMA_DC),
  chromaAc: huffmanCodes(CHROMA_AC),
};

/** AAN scale factors, which fold into the quantization divisors. */
const AAN = [1, 1.387039845, 1.306562965, 1.175875602, 1, 0.785694958, 0.5411961, 0.275899379];

/** A quantization table scaled for quality (0..1) the way libjpeg scales it, in zigzag order. */
function scaledTable(base: readonly number[], quality: number): Uint8Array {
  const q = Math.min(100, Math.max(1, Math.round(quality * 100)));
  const factor = q < 50 ? Math.floor(5000 / q) : 200 - q * 2;
  const table = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    table[ZIGZAG[i]!] = Math.min(255, Math.max(1, Math.floor((base[i]! * factor + 50) / 100)));
  }
  return table;
}

/** The divisors for the AAN DCT's output, natural order. */
function divisors(table: Uint8Array): Float64Array {
  const out = new Float64Array(64);
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const k = row * 8 + col;
      out[k] = 1 / (table[ZIGZAG[k]!]! * AAN[row]! * AAN[col]! * 8);
    }
  }
  return out;
}

/** Forward DCT (AAN, in place) of an 8x8 block, quantized into out in zigzag order. */
function forwardDct(data: Float64Array, divide: Float64Array, out: Int32Array): void {
  for (let off = 0; off < 64; off += 8) {
    const t0 = data[off]! + data[off + 7]!;
    const t7 = data[off]! - data[off + 7]!;
    const t1 = data[off + 1]! + data[off + 6]!;
    const t6 = data[off + 1]! - data[off + 6]!;
    const t2 = data[off + 2]! + data[off + 5]!;
    const t5 = data[off + 2]! - data[off + 5]!;
    const t3 = data[off + 3]! + data[off + 4]!;
    const t4 = data[off + 3]! - data[off + 4]!;
    const t10 = t0 + t3;
    const t13 = t0 - t3;
    const t11 = t1 + t2;
    const t12 = t1 - t2;
    data[off] = t10 + t11;
    data[off + 4] = t10 - t11;
    const z1 = (t12 + t13) * 0.707106781;
    data[off + 2] = t13 + z1;
    data[off + 6] = t13 - z1;
    const o10 = t4 + t5;
    const o11 = t5 + t6;
    const o12 = t6 + t7;
    const z5 = (o10 - o12) * 0.382683433;
    const z2 = 0.5411961 * o10 + z5;
    const z4 = 1.306562965 * o12 + z5;
    const z3 = o11 * 0.707106781;
    const z11 = t7 + z3;
    const z13 = t7 - z3;
    data[off + 5] = z13 + z2;
    data[off + 3] = z13 - z2;
    data[off + 1] = z11 + z4;
    data[off + 7] = z11 - z4;
  }
  for (let off = 0; off < 8; off++) {
    const t0 = data[off]! + data[off + 56]!;
    const t7 = data[off]! - data[off + 56]!;
    const t1 = data[off + 8]! + data[off + 48]!;
    const t6 = data[off + 8]! - data[off + 48]!;
    const t2 = data[off + 16]! + data[off + 40]!;
    const t5 = data[off + 16]! - data[off + 40]!;
    const t3 = data[off + 24]! + data[off + 32]!;
    const t4 = data[off + 24]! - data[off + 32]!;
    const t10 = t0 + t3;
    const t13 = t0 - t3;
    const t11 = t1 + t2;
    const t12 = t1 - t2;
    data[off] = t10 + t11;
    data[off + 32] = t10 - t11;
    const z1 = (t12 + t13) * 0.707106781;
    data[off + 16] = t13 + z1;
    data[off + 48] = t13 - z1;
    const o10 = t4 + t5;
    const o11 = t5 + t6;
    const o12 = t6 + t7;
    const z5 = (o10 - o12) * 0.382683433;
    const z2 = 0.5411961 * o10 + z5;
    const z4 = 1.306562965 * o12 + z5;
    const z3 = o11 * 0.707106781;
    const z11 = t7 + z3;
    const z13 = t7 - z3;
    data[off + 40] = z13 + z2;
    data[off + 24] = z13 - z2;
    data[off + 8] = z11 + z4;
    data[off + 56] = z11 - z4;
  }
  for (let i = 0; i < 64; i++) {
    const v = data[i]! * divide[i]!;
    out[ZIGZAG[i]!] = v > 0 ? (v + 0.5) | 0 : (v - 0.5) | 0;
  }
}

/** Bits of |value| (its JPEG magnitude category). */
function category(value: number): number {
  let v = value < 0 ? -value : value;
  let bits = 0;
  while (v > 0) {
    bits += 1;
    v >>= 1;
  }
  return bits;
}

/** Bytes are flushed into Blob parts this large, so the encoded file never sits whole in memory. */
const OUT_CHUNK = 1 << 20;

/** A big-endian 16-bit value as two bytes. */
function u16(n: number): number[] {
  return [(n >> 8) & 255, n & 255];
}

/** Streams RGBA rows into a baseline JPEG; push every row in order, then finish. */
export class JpegStream {
  private readonly width: number;
  private readonly height: number;
  private readonly lumaTable: Uint8Array;
  private readonly chromaTable: Uint8Array;
  private readonly lumaDivide: Float64Array;
  private readonly chromaDivide: Float64Array;
  /** The rows of the MCU row being gathered (16 rows of RGBA). */
  private readonly band: Uint8ClampedArray;
  private bandRows = 0;
  private rowsIn = 0;
  private readonly block = new Float64Array(64);
  private readonly coefficients = new Int32Array(64);
  private dcY = 0;
  private dcCb = 0;
  private dcCr = 0;
  private bits = 0;
  private bitCount = 0;
  private out: Bytes = new Uint8Array(OUT_CHUNK);
  private outLength = 0;
  private parts: BlobPart[] = [];

  constructor(args: { readonly width: number; readonly height: number; readonly quality: number }) {
    const { width, height } = args;
    if (width < 1 || height < 1 || width > 65_535 || height > 65_535) {
      throw new RangeError("A JPEG is at most 65,535 pixels on each side.");
    }
    this.width = width;
    this.height = height;
    this.lumaTable = scaledTable(LUMA_QUANT, args.quality);
    this.chromaTable = scaledTable(CHROMA_QUANT, args.quality);
    this.lumaDivide = divisors(this.lumaTable);
    this.chromaDivide = divisors(this.chromaTable);
    this.band = new Uint8ClampedArray(width * 16 * 4);
    this.writeHeaders();
  }

  /** Takes the next rows of the picture, top to bottom. */
  push(pixels: RgbaPixels): void {
    if (pixels.width !== this.width) throw new RangeError("Rows must be as wide as the JPEG.");
    const stride = this.width * 4;
    for (let row = 0; row < pixels.height; row++) {
      if (this.rowsIn >= this.height) throw new RangeError("More rows than the JPEG holds.");
      this.band.set(pixels.data.subarray(row * stride, (row + 1) * stride), this.bandRows * stride);
      this.bandRows += 1;
      this.rowsIn += 1;
      if (this.bandRows === 16 || this.rowsIn === this.height) this.encodeBand();
    }
  }

  /** Ends the file; every row must have been pushed. */
  finish(): Blob {
    if (this.rowsIn !== this.height) throw new RangeError("The JPEG is missing rows.");
    // Pad the last byte with ones, as the standard asks.
    if (this.bitCount > 0) this.writeBits(0x7f >> (this.bitCount - 1), 8 - this.bitCount);
    this.writeMarker([0xff, 0xd9]);
    this.flush();
    const blob = new Blob(this.parts, { type: "image/jpeg" });
    this.parts = [];
    return blob;
  }

  private encodeBand(): void {
    const stride = this.width * 4;
    // Rows past the picture's end repeat its last row.
    for (let row = this.bandRows; row < 16; row++) {
      this.band.copyWithin(row * stride, (this.bandRows - 1) * stride, this.bandRows * stride);
    }
    for (let x = 0; x < this.width; x += 16) {
      this.dcY = this.lumaBlock(x, 0, this.dcY);
      this.dcY = this.lumaBlock(x + 8, 0, this.dcY);
      this.dcY = this.lumaBlock(x, 8, this.dcY);
      this.dcY = this.lumaBlock(x + 8, 8, this.dcY);
      this.dcCb = this.chromaBlock(x, -0.168736, -0.331264, 0.5, this.dcCb);
      this.dcCr = this.chromaBlock(x, 0.5, -0.418688, -0.081312, this.dcCr);
    }
    this.bandRows = 0;
  }

  /** Offset in the band of pixel (x, y), with x past the right edge repeating the last column. */
  private at(x: number, y: number): number {
    return (y * this.width + Math.min(x, this.width - 1)) * 4;
  }

  private lumaBlock(x0: number, y0: number, dc: number): number {
    const { band, block } = this;
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        const p = this.at(x0 + x, y0 + y);
        block[y * 8 + x] = 0.299 * band[p]! + 0.587 * band[p + 1]! + 0.114 * band[p + 2]! - 128;
      }
    }
    return this.encodeBlock(this.lumaDivide, dc, CODES.lumaDc, CODES.lumaAc);
  }

  /** A chroma block of the 16x16 MCU at x0, each sample the mean of four pixels. */
  private chromaBlock(x0: number, kr: number, kg: number, kb: number, dc: number): number {
    const { band, block } = this;
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        for (const [dx, dy] of [
          [0, 0],
          [1, 0],
          [0, 1],
          [1, 1],
        ] as const) {
          const p = this.at(x0 + x * 2 + dx, y * 2 + dy);
          r += band[p]!;
          g += band[p + 1]!;
          b += band[p + 2]!;
        }
        block[y * 8 + x] = (kr * r + kg * g + kb * b) / 4;
      }
    }
    return this.encodeBlock(this.chromaDivide, dc, CODES.chromaDc, CODES.chromaAc);
  }

  /** Transforms, quantizes and writes the block; returns its DC for the next one. */
  private encodeBlock(
    divide: Float64Array,
    previousDc: number,
    dcCodes: HuffmanCodes,
    acCodes: HuffmanCodes,
  ): number {
    const du = this.coefficients;
    forwardDct(this.block, divide, du);
    const dc = du[0]!;
    const diff = dc - previousDc;
    if (diff === 0) {
      this.writeBits(dcCodes.code[0]!, dcCodes.length[0]!);
    } else {
      const size = category(diff);
      this.writeBits(dcCodes.code[size]!, dcCodes.length[size]!);
      this.writeBits(diff < 0 ? diff + (1 << size) - 1 : diff, size);
    }
    let last = 63;
    while (last > 0 && du[last] === 0) last -= 1;
    let zeros = 0;
    for (let i = 1; i <= last; i++) {
      const value = du[i]!;
      if (value === 0) {
        zeros += 1;
        continue;
      }
      while (zeros >= 16) {
        this.writeBits(acCodes.code[0xf0]!, acCodes.length[0xf0]!);
        zeros -= 16;
      }
      const size = category(value);
      const symbol = (zeros << 4) | size;
      this.writeBits(acCodes.code[symbol]!, acCodes.length[symbol]!);
      this.writeBits(value < 0 ? value + (1 << size) - 1 : value, size);
      zeros = 0;
    }
    if (last < 63) this.writeBits(acCodes.code[0]!, acCodes.length[0]!);
    return dc;
  }

  private writeBits(value: number, count: number): void {
    if (count === 0) return;
    this.bits = ((this.bits << count) | (value & ((1 << count) - 1))) >>> 0;
    this.bitCount += count;
    while (this.bitCount >= 8) {
      this.bitCount -= 8;
      const byte = (this.bits >>> this.bitCount) & 0xff;
      this.writeByte(byte);
      // A 0xFF in the entropy-coded data is stuffed with a zero, so it can't read as a marker.
      if (byte === 0xff) this.writeByte(0);
    }
    this.bits &= (1 << this.bitCount) - 1;
  }

  private writeByte(byte: number): void {
    if (this.outLength === this.out.length) this.flush();
    this.out[this.outLength++] = byte;
  }

  private writeMarker(bytes: readonly number[]): void {
    for (const byte of bytes) this.writeByte(byte);
  }

  private flush(): void {
    if (this.outLength === 0) return;
    this.parts.push(this.out.slice(0, this.outLength));
    this.outLength = 0;
    // Gathered parts move into a Blob, which the browser may keep outside the page's memory.
    if (this.parts.length >= 16) this.parts = [new Blob(this.parts)];
  }

  private writeHeaders(): void {
    this.writeMarker([0xff, 0xd8]);
    // JFIF 1.1, no density, no thumbnail.
    this.writeMarker([0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
    this.writeMarker([
      0xff,
      0xdb,
      ...u16(2 + 65 * 2),
      0,
      ...this.lumaTable,
      1,
      ...this.chromaTable,
    ]);
    this.writeMarker([
      0xff,
      0xc0,
      ...u16(17),
      8,
      ...u16(this.height),
      ...u16(this.width),
      3,
      1,
      0x22,
      0,
      2,
      0x11,
      1,
      3,
      0x11,
      1,
    ]);
    const tables: [number, HuffmanSpec][] = [
      [0x00, LUMA_DC],
      [0x10, LUMA_AC],
      [0x01, CHROMA_DC],
      [0x11, CHROMA_AC],
    ];
    for (const [id, spec] of tables) {
      this.writeMarker([
        0xff,
        0xc4,
        ...u16(2 + 1 + 16 + spec.values.length),
        id,
        ...spec.counts,
        ...spec.values,
      ]);
    }
    this.writeMarker([0xff, 0xda, ...u16(12), 3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 0x3f, 0]);
  }
}
