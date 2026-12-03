/**
 * Pixel helpers for the size bench (size.mjs), plain Node with no dependencies: a strict PNG
 * decoder to 8-bit RGBA (so two PNGs compare by what they show, not by their bytes) and SSIM.
 */
import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Decodes a PNG to 8-bit RGBA, reading every critical chunk and tRNS, and checking each chunk's
 * CRC. Interlaced and 16-bit files are refused: an 8-bit export decoded from either could not
 * match the reference exactly anyway, so refusing them only fails earlier with a clearer reason.
 */
export function decodePng(bytes) {
  if (!bytes.subarray(0, 8).equals(SIGNATURE)) throw new Error("not a PNG");
  let offset = 8;
  let header = null;
  let palette = null;
  let transparency = null;
  const data = [];
  let ended = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    if (offset + 12 + length > bytes.length) throw new Error("truncated chunk " + type);
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    const crc = bytes.readUInt32BE(offset + 8 + length);
    if (crc32(bytes.subarray(offset + 4, offset + 8 + length)) !== crc)
      throw new Error("bad CRC in " + type);
    offset += 12 + length;
    if (type === "IHDR") {
      header = {
        width: body.readUInt32BE(0),
        height: body.readUInt32BE(4),
        depth: body[8],
        colorType: body[9],
        interlace: body[12],
      };
    } else if (type === "PLTE") palette = body;
    else if (type === "tRNS") transparency = body;
    else if (type === "IDAT") data.push(body);
    else if (type === "IEND") {
      ended = true;
      break;
    }
  }
  if (header === null || !ended || data.length === 0) throw new Error("truncated PNG");
  const { width, height, depth, colorType, interlace } = header;
  const channels = CHANNELS[colorType];
  if (channels === undefined) throw new Error("bad color type " + colorType);
  if (interlace !== 0) throw new Error("interlaced PNG");
  if (depth === 16) throw new Error("16-bit PNG");
  if (colorType === 3 && palette === null) throw new Error("palette PNG without PLTE");
  const bitsPerPixel = channels * depth;
  const stride = Math.ceil((width * bitsPerPixel) / 8);
  const step = Math.max(1, bitsPerPixel >> 3);
  const raw = inflateSync(Buffer.concat(data));
  if (raw.length !== height * (stride + 1)) throw new Error("image data has the wrong length");
  const rgba = Buffer.alloc(width * height * 4);
  let previous = new Uint8Array(stride);
  let row = new Uint8Array(stride);
  const maxSample = (1 << depth) - 1;
  const scale = (v) => Math.round((v * 255) / maxSample);
  for (let y = 0; y < height; y++) {
    const at = y * (stride + 1);
    const filter = raw[at];
    for (let i = 0; i < stride; i++) {
      const x = raw[at + 1 + i];
      const a = i >= step ? row[i - step] : 0;
      const b = previous[i];
      const c = i >= step ? previous[i - step] : 0;
      switch (filter) {
        case 0:
          row[i] = x;
          break;
        case 1:
          row[i] = (x + a) & 255;
          break;
        case 2:
          row[i] = (x + b) & 255;
          break;
        case 3:
          row[i] = (x + ((a + b) >> 1)) & 255;
          break;
        case 4:
          row[i] = (x + paeth(a, b, c)) & 255;
          break;
        default:
          throw new Error("bad filter " + filter);
      }
    }
    const sample = (x, channel) => {
      if (depth === 8) return row[x * channels + channel];
      const bit = (x * channels + channel) * depth;
      return (row[bit >> 3] >> (8 - depth - (bit & 7))) & maxSample;
    };
    for (let x = 0; x < width; x++) {
      const out = (y * width + x) * 4;
      if (colorType === 3) {
        const index = sample(x, 0);
        if (index * 3 + 2 >= palette.length) throw new Error("palette index out of range");
        rgba[out] = palette[index * 3];
        rgba[out + 1] = palette[index * 3 + 1];
        rgba[out + 2] = palette[index * 3 + 2];
        rgba[out + 3] =
          transparency !== null && index < transparency.length ? transparency[index] : 255;
      } else if (colorType === 0 || colorType === 4) {
        const gray = sample(x, 0);
        rgba[out] = rgba[out + 1] = rgba[out + 2] = scale(gray);
        if (colorType === 4) rgba[out + 3] = scale(sample(x, 1));
        else
          rgba[out + 3] = transparency !== null && transparency.readUInt16BE(0) === gray ? 0 : 255;
      } else {
        const r = sample(x, 0);
        const g = sample(x, 1);
        const b = sample(x, 2);
        rgba[out] = r;
        rgba[out + 1] = g;
        rgba[out + 2] = b;
        if (colorType === 6) rgba[out + 3] = sample(x, 3);
        else
          rgba[out + 3] =
            transparency !== null &&
            transparency.readUInt16BE(0) === r &&
            transparency.readUInt16BE(2) === g &&
            transparency.readUInt16BE(4) === b
              ? 0
              : 255;
      }
    }
    [previous, row] = [row, previous];
  }
  return { width, height, rgba };
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** SHA-256 of a decoded image's size and RGBA samples. */
export function pixelHash({ width, height, rgba }) {
  return createHash("sha256")
    .update(width + "x" + height + ":")
    .update(rgba)
    .digest("hex");
}

/** Luma of RGBA composited over white, as floats. */
function luma({ width, height, rgba }) {
  const out = new Float64Array(width * height);
  for (let i = 0; i < out.length; i++) {
    const a = rgba[i * 4 + 3] / 255;
    const over = (v) => v * a + 255 * (1 - a);
    out[i] =
      0.299 * over(rgba[i * 4]) + 0.587 * over(rgba[i * 4 + 1]) + 0.114 * over(rgba[i * 4 + 2]);
  }
  return out;
}

const KERNEL = (() => {
  const radius = 5;
  const weights = Array.from({ length: radius * 2 + 1 }, (_, i) =>
    Math.exp(-((i - radius) ** 2) / (2 * 1.5 * 1.5)),
  );
  const sum = weights.reduce((total, w) => total + w, 0);
  return weights.map((w) => w / sum);
})();

/** Separable 11-tap Gaussian blur, clamped at the edges. */
function blur(values, width, height) {
  const radius = (KERNEL.length - 1) / 2;
  const across = new Float64Array(values.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let total = 0;
      for (let k = 0; k < KERNEL.length; k++) {
        const sx = Math.min(width - 1, Math.max(0, x + k - radius));
        total += KERNEL[k] * values[y * width + sx];
      }
      across[y * width + x] = total;
    }
  }
  const out = new Float64Array(values.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let total = 0;
      for (let k = 0; k < KERNEL.length; k++) {
        const sy = Math.min(height - 1, Math.max(0, y + k - radius));
        total += KERNEL[k] * across[sy * width + x];
      }
      out[y * width + x] = total;
    }
  }
  return out;
}

/** Mean SSIM (Wang et al., Gaussian window 11, sigma 1.5) of two same-size RGBA images, on luma. */
export function ssim(a, b) {
  if (a.width !== b.width || a.height !== b.height) return 0;
  const { width, height } = a;
  const x = luma(a);
  const y = luma(b);
  const product = (p, q) => p.map((v, i) => v * q[i]);
  const mx = blur(x, width, height);
  const my = blur(y, width, height);
  const sxx = blur(product(x, x), width, height);
  const syy = blur(product(y, y), width, height);
  const sxy = blur(product(x, y), width, height);
  const c1 = (0.01 * 255) ** 2;
  const c2 = (0.03 * 255) ** 2;
  let total = 0;
  for (let i = 0; i < x.length; i++) {
    const vx = sxx[i] - mx[i] * mx[i];
    const vy = syy[i] - my[i] * my[i];
    const cov = sxy[i] - mx[i] * my[i];
    total +=
      ((2 * mx[i] * my[i] + c1) * (2 * cov + c2)) /
      ((mx[i] * mx[i] + my[i] * my[i] + c1) * (vx + vy + c2));
  }
  return total / x.length;
}
