/**
 * The PNG encoder for exports. Canvas encoders write every pixel as RGBA with one fixed filter at
 * a fast compression level; this one writes the same pixels in the smallest color type that holds
 * them exactly and deflates them as a stream, so the file shows exactly what the canvas held.
 * It writes no ancillary chunks: nothing but the picture leaves with the file.
 */

/** Pixels as `getImageData` returns them: RGBA, not premultiplied, row by row. */
export type RgbaPixels = {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
};

type Bytes = Uint8Array<ArrayBuffer>;

const SIGNATURE: Bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const COLOR_RGB = 2;
const COLOR_RGBA = 6;
/** Filtered rows handed to the compressor at a time. */
const BATCH_BYTES = 1 << 18;

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(parts: readonly Bytes[]): number {
  let c = -1;
  for (const bytes of parts) {
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 255]! ^ (c >>> 8);
  }
  return (c ^ -1) >>> 0;
}

function uint32(value: number): Bytes {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value);
  return bytes;
}

/** A chunk as the parts of a Blob: length, type, data and CRC, without copying the data. */
function chunk(type: string, data: Bytes): readonly Bytes[] {
  const name: Bytes = new Uint8Array(new TextEncoder().encode(type));
  return [uint32(data.length), name, data, uint32(crc32([name, data]))];
}

function isOpaque(data: Uint8ClampedArray): boolean {
  for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return false;
  return true;
}

/** Deflates (zlib format) what `write` feeds in, holding at most one batch of input at a time. */
async function deflate(
  write: (push: (bytes: Bytes) => Promise<void>) => Promise<void>,
): Promise<Bytes> {
  const stream = new CompressionStream("deflate");
  const output = new Response(stream.readable).arrayBuffer();
  const writer = stream.writable.getWriter();
  try {
    await write(async (bytes) => {
      await writer.ready;
      await writer.write(bytes);
    });
    await writer.close();
  } catch (cause) {
    await writer.abort(cause).catch(() => undefined);
    throw cause;
  }
  return new Uint8Array(await output);
}

/** Encodes `image` as a PNG that decodes to exactly its pixels. */
export async function encodePng(image: RgbaPixels): Promise<Blob> {
  const { width, height, data } = image;
  const opaque = isOpaque(data);
  const channels = opaque ? 3 : 4;
  const stride = width * channels;
  const rowsPerBatch = Math.max(1, Math.floor(BATCH_BYTES / (stride + 1)));

  const compressed = await deflate(async (push) => {
    for (let top = 0; top < height; top += rowsPerBatch) {
      const rows = Math.min(rowsPerBatch, height - top);
      const batch = new Uint8Array(rows * (stride + 1));
      for (let r = 0; r < rows; r++) {
        let out = r * (stride + 1) + 1;
        const start = (top + r) * width * 4;
        if (!opaque) {
          batch.set(data.subarray(start, start + width * 4), out);
          continue;
        }
        for (let i = start, end = start + width * 4; i < end; i += 4) {
          batch[out] = data[i]!;
          batch[out + 1] = data[i + 1]!;
          batch[out + 2] = data[i + 2]!;
          out += 3;
        }
      }
      await push(batch);
    }
  });

  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  header[9] = opaque ? COLOR_RGB : COLOR_RGBA;
  return new Blob(
    [
      SIGNATURE,
      ...chunk("IHDR", header),
      ...chunk("IDAT", compressed),
      ...chunk("IEND", new Uint8Array(0)),
    ],
    { type: "image/png" },
  );
}
