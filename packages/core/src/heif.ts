import { SAFE_CANVAS_PIXELS } from "./image/layout";
import type { ImageSize } from "./image/geometry";

/** HEVC-coded HEIF brands (iPhone, Samsung and libheif photos). AVIF's brands are left to the browser. */
const HEIF_BRANDS: ReadonlySet<string> = new Set([
  "heic",
  "heix",
  "heim",
  "heis",
  "hevc",
  "hevx",
  "hevm",
  "hevs",
]);

/**
 * True when `head`, the first bytes of a file, opens with an ISO-BMFF `ftyp` box that names a
 * HEVC HEIF brand as its major brand or a compatible one. Names and MIME types can't be trusted
 * for this: phones and messengers ship HEIC as `.jpg`, `.HEIC` or `application/octet-stream`.
 */
export function isHeifContainer(head: Uint8Array): boolean {
  if (head.byteLength < 16) return false;
  const brand = (offset: number) => String.fromCharCode(...head.subarray(offset, offset + 4));
  if (brand(4) !== "ftyp") return false;
  const boxEnd = Math.min(
    new DataView(head.buffer, head.byteOffset, head.byteLength).getUint32(0),
    head.byteLength,
  );
  if (HEIF_BRANDS.has(brand(8))) return true;
  // Compatible brands follow the major brand and its minor version.
  for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
    if (HEIF_BRANDS.has(brand(offset))) return true;
  }
  return false;
}

/**
 * Largest HEIC/HEIF file handed to libheif, the project store's per-file cap (`MAX_STORED_BYTES`):
 * a larger photo couldn't be saved in the browser anyway, and libheif needs the whole file in
 * memory, twice, before it reads a pixel.
 */
export const MAX_HEIF_BYTES = 200 * 1024 * 1024;

/**
 * Largest picture libheif is asked to decode: 8192 × 8192, four times the iOS canvas cap
 * (`SAFE_CANVAS_PIXELS`), so a 48 MP phone photo (8064 × 6048) still opens. The decoder and the
 * `ImageData` it fills are sized from the dimensions the file declares, so a small crafted file
 * claiming a huge picture is refused before anything that large is allocated.
 */
export const MAX_HEIF_PIXELS = 4 * SAFE_CANVAS_PIXELS;

/** True when a HEIF picture of the declared `size` is small enough to decode. */
export function heifSizeFits(size: ImageSize): boolean {
  return size.width > 0 && size.height > 0 && size.width * size.height <= MAX_HEIF_PIXELS;
}
