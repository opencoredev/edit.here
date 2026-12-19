/** EXIF orientation (1 to 8) of a JPEG, as browsers apply it on decode. */
export type ExifOrientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

const ORIENTATION_TAG = 0x0112;

function isOrientation(value: number): value is ExifOrientation {
  return Number.isInteger(value) && value >= 1 && value <= 8;
}

/** The orientation in the APP1 `Exif` segment of `head`, the first bytes of a JPEG; 1 when none. */
export function jpegOrientation(head: Uint8Array): ExifOrientation {
  if (head[0] !== 0xff || head[1] !== 0xd8) return 1;
  const data = new DataView(head.buffer, head.byteOffset, head.byteLength);
  let at = 2;
  while (at + 4 <= head.length && head[at] === 0xff) {
    const marker = head[at + 1]!;
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return 1;
    const end = at + 2 + data.getUint16(at + 2);
    if (end > head.length) return 1;
    if (marker === 0xe1 && end - at >= 18 && data.getUint32(at + 4) === 0x45786966) {
      return tiffOrientation(head.subarray(at + 10, end));
    }
    at = end;
  }
  return 1;
}

function tiffOrientation(tiff: Uint8Array): ExifOrientation {
  if (tiff.length < 8) return 1;
  const data = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
  const order = data.getUint16(0);
  if (order !== 0x4949 && order !== 0x4d4d) return 1;
  const little = order === 0x4949;
  const ifd = data.getUint32(4, little);
  if (ifd + 2 > tiff.length) return 1;
  const count = data.getUint16(ifd, little);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > tiff.length) return 1;
    if (data.getUint16(entry, little) !== ORIENTATION_TAG) continue;
    const value = data.getUint16(entry + 8, little);
    return isOrientation(value) ? value : 1;
  }
  return 1;
}
