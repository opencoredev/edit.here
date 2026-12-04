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
