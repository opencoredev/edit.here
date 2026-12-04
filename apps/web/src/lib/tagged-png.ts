/**
 * Wraps decoded RGBA pixels in a PNG that names their color space, so the browser's own color
 * management can read them: libheif hands back pixels in the photo's primaries with no conversion,
 * and the browser would show them as sRGB. The pixel data is stored, not compressed: the PNG only
 * lives until the browser decodes it.
 */

type Bytes = Uint8Array<ArrayBuffer>;

/** What the pixels are in: an ICC profile, or ITU-T H.273 primaries and transfer code points. */
export type PngColorTag =
  | { readonly kind: "icc"; readonly profile: Uint8Array }
  | { readonly kind: "cicp"; readonly primaries: number; readonly transfer: number };

/** Straight-alpha RGBA rows, as `ImageData` holds them. */
export type Pixels = Pick<ImageData, "width" | "height" | "data">;

const SIGNATURE: Bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const COLOR_RGBA = 6;
/** The largest stored deflate block. */
const STORED_BLOCK = 0xffff;
/** IDAT chunks are cut at this length; one chunk may not reach 2 GiB. */
const IDAT_BYTES = 1 << 24;
/** cICP matrix coefficients and range for full-range RGB. */
const CICP_RGB = 0;
const CICP_FULL_RANGE = 1;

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

function chunk(type: string, data: Bytes): readonly Bytes[] {
  const name: Bytes = new Uint8Array(new TextEncoder().encode(type));
  return [uint32(data.length), name, data, uint32(crc32([name, data]))];
}

/** The scanlines of `pixels`, each behind filter byte 0, as a zlib stream of stored blocks. */
function storedZlib(pixels: Pixels): Bytes {
  const row = pixels.width * 4;
  const rawLength = pixels.height * (row + 1);
  const blocks = Math.max(1, Math.ceil(rawLength / STORED_BLOCK));
  const out = new Uint8Array(2 + rawLength + blocks * 5 + 4);
  const view = new DataView(out.buffer);
  out[0] = 0x78;
  out[1] = 0x01;
  let at = 2;
  let blockLeft = 0;
  let written = 0;
  let a = 1;
  let b = 0;
  const write = (source: Uint8ClampedArray | Uint8Array): void => {
    for (let i = 0; i < source.length;) {
      if (blockLeft === 0) {
        blockLeft = Math.min(STORED_BLOCK, rawLength - written);
        out[at] = written + blockLeft === rawLength ? 1 : 0;
        view.setUint16(at + 1, blockLeft, true);
        view.setUint16(at + 3, ~blockLeft & 0xffff, true);
        at += 5;
      }
      const take = Math.min(blockLeft, source.length - i);
      const part = source.subarray(i, i + take);
      out.set(part, at);
      for (let k = 0; k < take; k++) {
        a += part[k]!;
        b += a;
        if ((k & 0xfff) === 0xfff) {
          a %= 65521;
          b %= 65521;
        }
      }
      a %= 65521;
      b %= 65521;
      at += take;
      i += take;
      blockLeft -= take;
      written += take;
    }
  };
  const filter = new Uint8Array(1);
  for (let y = 0; y < pixels.height; y++) {
    write(filter);
    write(pixels.data.subarray(y * row, (y + 1) * row));
  }
  view.setUint32(at, ((b << 16) | a) >>> 0);
  return out;
}

async function deflate(bytes: Uint8Array): Promise<Bytes> {
  const stream = new Blob([bytes.slice()]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function tagChunk(tag: PngColorTag): Promise<readonly Bytes[]> {
  switch (tag.kind) {
    case "icc": {
      const name = new TextEncoder().encode("ICC profile");
      const zlib = await deflate(tag.profile);
      const data = new Uint8Array(name.length + 2 + zlib.length);
      data.set(name);
      data.set(zlib, name.length + 2);
      return chunk("iCCP", data);
    }
    case "cicp":
      return chunk(
        "cICP",
        new Uint8Array([tag.primaries, tag.transfer, CICP_RGB, CICP_FULL_RANGE]),
      );
    default: {
      const _exhaustive: never = tag;
      return _exhaustive;
    }
  }
}

/** A PNG holding exactly `pixels` (straight alpha) that declares them to be in `tag`'s space. */
export async function taggedPng(pixels: Pixels, tag: PngColorTag): Promise<Blob> {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, pixels.width);
  view.setUint32(4, pixels.height);
  header[8] = 8;
  header[9] = COLOR_RGBA;
  const zlib = storedZlib(pixels);
  const idat: Bytes[] = [];
  for (let at = 0; at < zlib.length; at += IDAT_BYTES) {
    idat.push(...chunk("IDAT", zlib.subarray(at, at + IDAT_BYTES)));
  }
  return new Blob(
    [
      SIGNATURE,
      ...chunk("IHDR", header),
      ...(await tagChunk(tag)),
      ...idat,
      ...chunk("IEND", new Uint8Array(0)),
    ],
    { type: "image/png" },
  );
}
