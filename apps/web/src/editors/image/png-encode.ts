/**
 * The PNG encoder for exports. Canvas encoders write every pixel as RGBA with one fixed filter at
 * a fast compression level; this one writes the same pixels in the smallest color type that holds
 * them exactly, with the filter and compression that suit the picture, so the file shows exactly
 * what the canvas held. It writes no ancillary chunks: nothing but the picture leaves with the file.
 */
import { RunDeflater } from "./run-deflate";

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
const FILTER_NONE = 0;
const FILTER_SUB = 1;
const FILTER_PAETH = 4;
/**
 * Rows in each strip the coding trial compresses, and at most how many bytes it compresses. Rows
 * so wide that a strip would pass that limit are sampled in thinner strips.
 */
const SAMPLE_ROWS = 8;
const SAMPLE_BYTES = 1 << 18;
/** Small images sample at most this fraction of their rows, so the trial adds little to the export. */
const SAMPLE_SHARE = 8;
/**
 * The most pixels this encoder takes. Larger images keep the browser's own encoder, which is
 * faster; compressing them harder would add too much time to the export.
 *
 * This and the limits below are measured: they keep a PNG export within 2.5 times the browser
 * encoder's time and no more than 400 ms over it (`bench/export-timing.mjs`).
 */
export const PNG_COMPACT_MAX_PIXELS = 12_000_000;
/** The most pixels for the run coder, which takes about 45 ns per pixel more than the browser. */
const RUNS_MAX_PIXELS = 6_000_000;
/** Above this unfiltered zlib ratio (compressed / raw) the image is a photo; screenshots are near 0.02. */
const PHOTO_RATIO = 0.3;
/** Below this ratio the image is flat, where the Sub filter has never compressed smaller. */
const FLAT_RATIO = 0.05;
/**
 * zlib's time per pixel grows with how little the image compresses: about `BASE + PER_RATIO *
 * ratio` ns per pixel. Its estimate for the whole image must fit the budget, in ns.
 */
const ZLIB_COST_BASE = 12;
const ZLIB_COST_PER_RATIO = 110;
const ZLIB_BUDGET = 300_000_000;
/** Filtered rows handed to the compressor at a time. */
export const PNG_BATCH_BYTES = 1 << 18;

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
  const words = new Uint32Array(data.buffer, data.byteOffset, data.length >> 2);
  for (let i = 0; i < words.length; i++) if (words[i]! < 0xff000000) return false;
  return true;
}

/** Deflates (zlib format) what `write` feeds in, holding at most one batch of input at a time. */
async function deflate(
  write: (push: (bytes: Bytes) => Promise<void>) => Promise<void>,
): Promise<Bytes> {
  const stream = new CompressionStream("deflate");
  const output = new Response(stream.readable).arrayBuffer();
  output.catch(() => undefined);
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

type Filter = typeof FILTER_NONE | typeof FILTER_SUB | typeof FILTER_PAETH;

/**
 * How the rows are compressed: by the browser's zlib, which finds repeats anywhere and suits flat
 * screenshots and documents, or by `RunDeflater` after the Paeth filter, which suits photos.
 */
type Coding =
  | { readonly kind: "zlib"; readonly filter: typeof FILTER_NONE | typeof FILTER_SUB }
  | { readonly kind: "runs" };

/** Writes row `y` of `data` at `at` as a filter byte and `channels` bytes per pixel, filtered. */
function writeRow(
  data: Uint8ClampedArray,
  y: number,
  width: number,
  channels: number,
  filter: Filter,
  out: Bytes,
  at: number,
): void {
  out[at] = filter;
  let o = at + 1;
  const start = y * width * 4;
  const end = start + width * 4;
  switch (filter) {
    case FILTER_NONE: {
      if (channels === 4) {
        out.set(data.subarray(start, end), o);
        return;
      }
      const words = new Uint32Array(data.buffer, data.byteOffset, data.length >> 2);
      for (let i = start >> 2, last = end >> 2; i < last; i++) {
        const word = words[i]!;
        out[o] = word;
        out[o + 1] = word >>> 8;
        out[o + 2] = word >>> 16;
        o += 3;
      }
      return;
    }
    case FILTER_SUB: {
      for (let k = 0; k < channels; k++) out[o + k] = data[start + k]!;
      o += channels;
      for (let i = start + 4; i < end; i += 4) {
        for (let k = 0; k < channels; k++) out[o + k] = (data[i + k]! - data[i - 4 + k]!) & 255;
        o += channels;
      }
      return;
    }
    case FILTER_PAETH: {
      // The first row has nothing above, where Paeth predicts from the left: the Sub filter.
      if (y === 0) {
        writeRow(data, y, width, channels, FILTER_SUB, out, at);
        out[at] = FILTER_PAETH;
        return;
      }
      const up = width * 4;
      for (let k = 0; k < channels; k++)
        out[o + k] = (data[start + k]! - data[start - up + k]!) & 255;
      o += channels;
      for (let i = start + 4; i < end; i += 4) {
        for (let k = 0; k < channels; k++) {
          const left = data[i - 4 + k]!;
          const above = data[i - up + k]!;
          const corner = data[i - up - 4 + k]!;
          const toLeft = Math.abs(above - corner);
          const toAbove = Math.abs(left - corner);
          const toCorner = Math.abs(left + above - 2 * corner);
          const guess =
            toLeft <= toAbove && toLeft <= toCorner ? left : toAbove <= toCorner ? above : corner;
          out[o + k] = (data[i + k]! - guess) & 255;
        }
        o += channels;
      }
      return;
    }
    default: {
      const _exhaustive: never = filter;
      return _exhaustive;
    }
  }
}

/** The image's rows, filtered, in batches of about `BATCH_BYTES`. */
function* filteredBatches(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  channels: number,
  filter: Filter,
): Generator<Bytes> {
  const stride = width * channels + 1;
  const rowsPerBatch = Math.max(1, Math.floor(PNG_BATCH_BYTES / stride));
  for (let top = 0; top < height; top += rowsPerBatch) {
    const rows = Math.min(rowsPerBatch, height - top);
    const batch = new Uint8Array(rows * stride);
    for (let r = 0; r < rows; r++)
      writeRow(data, top + r, width, channels, filter, batch, r * stride);
    yield batch;
  }
}

/**
 * How the image should be compressed, judged by compressing strips sampled from it, or null when
 * every way would make the export too slow, or a single row is too wide to sample, and the browser's
 * encoder should write it. The strips hold at most `SAMPLE_BYTES`. Photos
 * barely compress with zlib, which is several times slower on them than the browser's encoder, so
 * they get the run coder. Everything else gets zlib with the filter that samples smaller, while
 * its estimated time fits the budget.
 */
async function chooseCoding(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  channels: number,
): Promise<Coding | null> {
  const pixels = width * height;
  const stride = width * channels + 1;
  if (stride > SAMPLE_BYTES) return null;
  const stripRows = Math.min(SAMPLE_ROWS, Math.floor(SAMPLE_BYTES / stride));
  const sampleBytes = Math.min(SAMPLE_BYTES, (stride * height) / SAMPLE_SHARE);
  const strips = Math.max(1, Math.floor(sampleBytes / (stride * stripRows)));
  const every = Math.max(stripRows, Math.floor(height / strips));
  const rows: number[] = [];
  for (let y = 0; y < height && rows.length < strips * stripRows; y++) {
    if (y % every < stripRows) rows.push(y);
  }
  const sampleSize = rows.length * stride;
  const compressedRatio = async (filter: typeof FILTER_NONE | typeof FILTER_SUB) => {
    const bytes = new Uint8Array(sampleSize);
    rows.forEach((y, i) => writeRow(data, y, width, channels, filter, bytes, i * stride));
    return (await deflate((push) => push(bytes))).length / sampleSize;
  };
  const fits = (ratio: number) =>
    pixels * (ZLIB_COST_BASE + ZLIB_COST_PER_RATIO * ratio) <= ZLIB_BUDGET;
  const none = await compressedRatio(FILTER_NONE);
  if (none > PHOTO_RATIO) return pixels <= RUNS_MAX_PIXELS ? { kind: "runs" } : null;
  if (none < FLAT_RATIO) return fits(none) ? { kind: "zlib", filter: FILTER_NONE } : null;
  const sub = await compressedRatio(FILTER_SUB);
  const [first, second] =
    sub < none
      ? ([
          [FILTER_SUB, sub],
          [FILTER_NONE, none],
        ] as const)
      : ([
          [FILTER_NONE, none],
          [FILTER_SUB, sub],
        ] as const);
  for (const [filter, ratio] of [first, second]) if (fits(ratio)) return { kind: "zlib", filter };
  return null;
}

function pngHeader(width: number, height: number, alpha: boolean): Bytes {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  header[9] = alpha ? COLOR_RGBA : COLOR_RGB;
  return header;
}

/**
 * A PNG written a strip of rows at a time, for pictures too large to hold whole: Paeth-filtered
 * and run-coded like a photo, each strip's compressed rows going out as their own IDAT chunk.
 * Without `alpha` it writes RGB and drops the alpha channel, so every pixel must be opaque.
 */
export class PngStream {
  private readonly width: number;
  private readonly height: number;
  private readonly channels: number;
  private readonly runs = new RunDeflater();
  private parts: BlobPart[];
  /** The last row pushed, which the next strip's first row is filtered against. */
  private previous: Uint8ClampedArray | null = null;
  private rowsIn = 0;

  constructor(args: { readonly width: number; readonly height: number; readonly alpha: boolean }) {
    this.width = args.width;
    this.height = args.height;
    this.channels = args.alpha ? 4 : 3;
    this.parts = [SIGNATURE, ...chunk("IHDR", pngHeader(args.width, args.height, args.alpha))];
  }

  /** Takes the next rows of the picture, top to bottom. */
  push(pixels: RgbaPixels): void {
    const { width, channels } = this;
    if (pixels.width !== width) throw new RangeError("Rows must be as wide as the PNG.");
    if (this.rowsIn + pixels.height > this.height) {
      throw new RangeError("More rows than the PNG holds.");
    }
    if (pixels.height === 0) return;
    const rowBytes = width * 4;
    const previous = this.previous;
    let data = pixels.data;
    if (previous !== null) {
      data = new Uint8ClampedArray(previous.length + pixels.data.length);
      data.set(previous);
      data.set(pixels.data, previous.length);
    }
    const first = previous === null ? 0 : 1;
    const last = first + pixels.height;
    const stride = width * channels + 1;
    const rowsPerBatch = Math.max(1, Math.floor(PNG_BATCH_BYTES / stride));
    for (let top = first; top < last; top += rowsPerBatch) {
      const rows = Math.min(rowsPerBatch, last - top);
      const batch = new Uint8Array(rows * stride);
      for (let r = 0; r < rows; r++) {
        writeRow(data, top + r, width, channels, FILTER_PAETH, batch, r * stride);
      }
      this.runs.push(batch);
    }
    this.previous = data.slice((last - 1) * rowBytes, last * rowBytes);
    this.rowsIn += pixels.height;
    this.parts.push(...chunk("IDAT", this.runs.take()));
  }

  /** Ends the file; every row must have been pushed. */
  finish(): Blob {
    if (this.rowsIn !== this.height) throw new RangeError("The PNG is missing rows.");
    const blob = new Blob(
      [...this.parts, ...chunk("IDAT", this.runs.finish()), ...chunk("IEND", new Uint8Array(0))],
      { type: "image/png" },
    );
    this.parts = [];
    return blob;
  }
}

/**
 * Encodes `image` as a PNG that decodes to exactly its pixels, or returns null when it would take
 * too long and the browser's encoder should write it instead.
 */
export async function encodePngCompact(image: RgbaPixels): Promise<Blob | null> {
  const { width, height, data } = image;
  if (width * height > PNG_COMPACT_MAX_PIXELS) return null;
  const opaque = isOpaque(data);
  const channels = opaque ? 3 : 4;
  const coding = await chooseCoding(data, width, height, channels);
  if (coding === null) return null;
  let compressed: Bytes;
  switch (coding.kind) {
    case "zlib": {
      compressed = await deflate(async (push) => {
        for (const batch of filteredBatches(data, width, height, channels, coding.filter)) {
          await push(batch);
        }
      });
      break;
    }
    case "runs": {
      const runs = new RunDeflater();
      for (const batch of filteredBatches(data, width, height, channels, FILTER_PAETH)) {
        runs.push(batch);
      }
      compressed = runs.finish();
      break;
    }
    default: {
      const _exhaustive: never = coding;
      return _exhaustive;
    }
  }

  return new Blob(
    [
      SIGNATURE,
      ...chunk("IHDR", pngHeader(width, height, !opaque)),
      ...chunk("IDAT", compressed),
      ...chunk("IEND", new Uint8Array(0)),
    ],
    { type: "image/png" },
  );
}
