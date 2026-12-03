import { inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import {
  encodePngCompact,
  PNG_BATCH_BYTES,
  PNG_COMPACT_MAX_PIXELS,
} from "../src/editors/image/png-encode";

/**
 * Decodes an 8-bit RGB or RGBA PNG back to RGBA, undoing every filter the encoder may write. `raw`
 * is the inflated image data, the filtered rows exactly as the encoder compressed them.
 */
function decodePng(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat: Uint8Array[] = [];
  for (let at = 8; at < bytes.length;) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      channels = data[9] === 6 ? 4 : 3;
    }
    if (type === "IDAT") idat.push(data);
    at += 12 + length;
  }
  const zlib = Buffer.concat(idat);
  const raw = inflateSync(zlib);
  const stride = width * channels;
  const rows = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    for (let x = 0; x < stride; x++) {
      const value = raw[y * (stride + 1) + 1 + x]!;
      const left = x >= channels ? rows[y * stride + x - channels]! : 0;
      const above = y > 0 ? rows[(y - 1) * stride + x]! : 0;
      const corner = x >= channels && y > 0 ? rows[(y - 1) * stride + x - channels]! : 0;
      const estimate = left + above - corner;
      const [a, b, c] = [
        Math.abs(estimate - left),
        Math.abs(estimate - above),
        Math.abs(estimate - corner),
      ];
      const paeth = a <= b && a <= c ? left : b <= c ? above : corner;
      const predicted = [0, left, above, (left + above) >> 1, paeth][filter]!;
      rows[y * stride + x] = (value + predicted) & 255;
    }
  }
  const rgba = new Uint8Array(width * height * 4).fill(255);
  for (let i = 0; i < width * height; i++) {
    for (let k = 0; k < channels; k++) rgba[i * 4 + k] = rows[i * channels + k]!;
  }
  // The run coder writes the zlib header 78 01; the browser's zlib writes 78 9c.
  const coder = zlib[1] === 0x01 ? "runs" : "zlib";
  return { width, height, rgba, raw, coder, stride: stride + 1 };
}

function image(width: number, height: number, pixel: (x: number, y: number) => readonly number[]) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 4);
  }
  return { width, height, data };
}

/** A repeatable pseudo-random byte per pixel and channel, standing in for photo noise. */
const noise = (x: number, y: number, k: number) => {
  let h = Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca6b) ^ Math.imul(k + 1, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  return (h ^ (h >>> 12)) >>> 24;
};

/** Encodes `input` and decodes the PNG again. */
async function roundTrip(input: ReturnType<typeof image>) {
  const blob = await encodePngCompact(input);
  if (blob === null) throw new Error("the encoder declined the image");
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const decoded = decodePng(bytes);
  return {
    bytes,
    size: [decoded.width, decoded.height],
    pixels: Buffer.from(decoded.rgba),
    raw: decoded.raw,
    stride: decoded.stride,
    coder: decoded.coder,
  };
}

const sizeOf = (input: ReturnType<typeof image>) => [input.width, input.height];
const pixelsOf = (input: ReturnType<typeof image>) => Buffer.from(input.data);

describe("encodePngCompact", () => {
  it.each([
    [
      "a flat screenshot",
      image(320, 200, (x, y) =>
        y < 40 ? [30, 30, 36, 255] : x % 50 < 2 ? [200, 0, 0, 255] : [250, 250, 250, 255],
      ),
    ],
    ["a gradient", image(300, 180, (x, y) => [x & 255, (x + y) & 255, (y * 3) & 255, 255])],
    [
      "a noisy photo",
      image(400, 300, (x, y) => [noise(x, y, 0), noise(x, y, 1), noise(x, y, 2), 255]),
    ],
    ["a transparent image", image(64, 64, (x, y) => [x * 4, 80, 120, y < 8 ? 0 : x])],
  ])("writes %s with exactly its pixels", async (_, input) => {
    const output = await roundTrip(input);
    expect(output.size).toEqual(sizeOf(input));
    expect(output.pixels.equals(pixelsOf(input))).toBe(true);
  });

  it("codes a noisy photo with the run coder after the Paeth filter", async () => {
    const input = image(400, 300, (x, y) => [noise(x, y, 0), noise(x, y, 1), noise(x, y, 2), 255]);
    const output = await roundTrip(input);
    expect(output.coder).toBe("runs");
    for (let y = 0; y < input.height; y++) expect(output.raw[y * output.stride]).toBe(4);
    expect(output.pixels.equals(pixelsOf(input))).toBe(true);
  });

  it("carries a run of one byte across the run coder's batches", async () => {
    // Noise, except for bands of gray steps around each batch boundary: there every pixel after
    // the Paeth filter is 4, the same as each row's filter byte, so one run of 4s crosses it.
    const width = 32;
    const stride = width * 3 + 1;
    const rowsPerBatch = Math.floor(PNG_BATCH_BYTES / stride);
    const boundaries = [rowsPerBatch, rowsPerBatch * 2];
    const height = rowsPerBatch * 2 + 100;
    const band = (y: number) => {
      for (const boundary of boundaries) {
        const step = [0, 90, 94, 98, 102][y - boundary + 2];
        if (step !== undefined) return step;
      }
      return undefined;
    };
    const input = image(width, height, (x, y) => {
      const step = band(y);
      if (step === undefined) return [noise(x, y, 0), noise(x, y, 1), noise(x, y, 2), 255];
      return [4 * x + step, 4 * x + step, 4 * x + step, 255];
    });
    const output = await roundTrip(input);
    expect(output.coder).toBe("runs");
    expect(output.stride).toBe(stride);
    for (const boundary of boundaries) {
      const at = boundary * stride;
      expect([...output.raw.subarray(at - stride + 4, at + 3 * stride)].every((b) => b === 4)).toBe(
        true,
      );
    }
    expect(output.size).toEqual(sizeOf(input));
    expect(output.pixels.equals(pixelsOf(input))).toBe(true);
  });

  it("samples no more than 256 KiB of a very wide image to choose its coding", async () => {
    const written: number[] = [];
    const Real = globalThis.CompressionStream;
    vi.stubGlobal(
      "CompressionStream",
      class {
        readonly readable: ReadableStream<Uint8Array>;
        readonly writable: WritableStream<Uint8Array<ArrayBuffer>>;
        constructor(format: CompressionFormat) {
          const real = new Real(format);
          const index = written.push(0) - 1;
          const counted = new TransformStream<Uint8Array<ArrayBuffer>, BufferSource>({
            transform(chunk, controller) {
              written[index]! += chunk.length;
              controller.enqueue(chunk);
            },
          });
          void counted.readable.pipeTo(real.writable).catch(() => undefined);
          this.readable = real.readable;
          this.writable = counted.writable;
        }
      },
    );
    try {
      const input = image(32000, 8, (x, y) => [
        noise(x, y, 0),
        noise(x, y, 1),
        noise(x, y, 2),
        255,
      ]);
      const output = await roundTrip(input);
      expect(output.coder).toBe("runs");
      expect(written.length).toBeGreaterThan(0);
      expect(Math.max(...written)).toBeLessThanOrEqual(1 << 18);
      expect(output.pixels.equals(pixelsOf(input))).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("hands rows too wide to sample back to the browser's encoder", async () => {
    const input = { width: 65536, height: 2, data: new Uint8ClampedArray(65536 * 2 * 4) };
    expect(await encodePngCompact(input)).toBeNull();
  });

  it("writes RGBA only when some pixel is not opaque", async () => {
    const opaque = await roundTrip(image(64, 64, (x) => [x * 4, 80, 120, 255]));
    const clear = await roundTrip(image(64, 64, (x, y) => [x * 4, 80, 120, y < 8 ? 0 : 255]));
    expect(opaque.bytes[25]).toBe(2);
    expect(clear.bytes[25]).toBe(6);
  });

  it("writes nothing but the picture", async () => {
    const { bytes } = await roundTrip(image(16, 16, () => [1, 2, 3, 255]));
    const types: string[] = [];
    for (let at = 8; at < bytes.length;) {
      types.push(String.fromCharCode(...bytes.subarray(at + 4, at + 8)));
      at += 12 + new DataView(bytes.buffer).getUint32(at);
    }
    expect(types).toEqual(["IHDR", "IDAT", "IEND"]);
  });

  it("hands images above its limit back to the browser's encoder", async () => {
    const width = 4000;
    const height = Math.ceil((PNG_COMPACT_MAX_PIXELS + 1) / width);
    expect(await encodePngCompact({ width, height, data: new Uint8ClampedArray(0) })).toBeNull();
  });
});
