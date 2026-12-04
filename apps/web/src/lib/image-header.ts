/**
 * Reads an image's stored size and EXIF orientation from the start of its file, without decoding
 * it, so a huge photo can be decoded in regions (or straight to a small preview) instead of whole.
 * JPEG and PNG only; anything else, or a file this can't read, decodes the usual way.
 */
import { exifOrientation, orientedSize, type ImageSize } from "@edit-here/core";

/** Where a JPEG's EXIF Orientation value sits in the file, so a copy can set it to 1. */
export type OrientationField = { readonly offset: number; readonly littleEndian: boolean };

export type ImageHeader = {
  /** The pixels as stored, before the EXIF orientation. */
  readonly stored: ImageSize;
  /** The EXIF Orientation tag, 1 (none) to 8. */
  readonly orientation: number;
  /** The tag's value in the file, when it turns the picture. */
  readonly orientationField: OrientationField | null;
};

/** The picture's size as the browser decodes it, with its EXIF orientation applied. */
export function headerSize(header: ImageHeader): ImageSize {
  return orientedSize(header.stored, exifOrientation(header.orientation).rotation);
}

/** Photos over this many pixels are never decoded whole on the page; smaller ones still are. */
export const LARGE_PHOTO_PIXELS = 12_000_000;

export function isLargePhoto(header: ImageHeader): boolean {
  const { width, height } = headerSize(header);
  return width * height > LARGE_PHOTO_PIXELS;
}

type FoundOrientation = { readonly value: number; readonly field: OrientationField };

/** What a parse of the first bytes found: the header, nothing usable, or that it needs more. */
type Parsed = ImageHeader | null | "more";

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** The Orientation tag (0x0112) of a TIFF block (EXIF's body) when it turns the picture. */
function tiffOrientation(bytes: Uint8Array, start: number, end: number): FoundOrientation | null {
  if (end - start < 8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const order = view.getUint16(start);
  if (order !== 0x4949 && order !== 0x4d4d) return null;
  const littleEndian = order === 0x4949;
  const ifd = start + view.getUint32(start + 4, littleEndian);
  if (ifd + 2 > end) return null;
  const count = view.getUint16(ifd, littleEndian);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > end) return null;
    if (view.getUint16(entry, littleEndian) !== 0x0112) continue;
    const value = view.getUint16(entry + 8, littleEndian);
    return value >= 2 && value <= 8 ? { value, field: { offset: entry + 8, littleEndian } } : null;
  }
  return null;
}

function parseJpeg(bytes: Uint8Array, complete: boolean): Parsed {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let found: FoundOrientation | null = null;
  let stored: { readonly width: number; readonly height: number } | null = null;
  let at = 2;
  for (;;) {
    if (at + 2 > bytes.length) return complete ? null : "more";
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    // The scan starts; browsers honor an EXIF block anywhere before it, after the frame too.
    if (marker === 0xda || marker === 0xd9) {
      if (stored === null) return null;
      return { stored, orientation: found?.value ?? 1, orientationField: found?.field ?? null };
    }
    if (at + 4 > bytes.length) return complete ? null : "more";
    const length = view.getUint16(at + 2);
    const end = at + 2 + length;
    if (length < 2) return null;
    if (end > bytes.length) return complete ? null : "more";
    const body = at + 4;
    // Start of frame: every SOFn but DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 7) return null;
      const height = view.getUint16(body + 1);
      const width = view.getUint16(body + 3);
      if (width === 0 || height === 0) return null;
      stored = { width, height };
    }
    const exif =
      marker === 0xe1 &&
      length >= 8 &&
      String.fromCharCode(...bytes.subarray(body, body + 6)) === "Exif\0\0";
    // The first EXIF block is the photo's; a later one (a thumbnail's or an extension) is not.
    if (exif && found === null) found = tiffOrientation(bytes, body + 6, end);
    at = end;
  }
}

function parsePng(bytes: Uint8Array, complete: boolean): Parsed {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 33) return complete ? null : "more";
  if (String.fromCharCode(...bytes.subarray(12, 16)) !== "IHDR") return null;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width === 0 || height === 0) return null;
  // An eXIf chunk before the pixels may turn the picture, and browsers differ on honoring it.
  let at = 8;
  for (;;) {
    if (at + 8 > bytes.length) return complete ? null : "more";
    const length = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const upright = { stored: { width, height }, orientation: 1, orientationField: null };
    if (type === "IDAT" || type === "IEND") return upright;
    if (type === "eXIf") {
      if (at + 8 + length > bytes.length) return complete ? null : "more";
      return tiffOrientation(bytes, at + 8, at + 8 + length) === null ? upright : null;
    }
    at += 12 + length;
  }
}

/** Parses the first bytes of a file; complete says they are the whole file. */
export function parseImageHeader(bytes: Uint8Array, complete: boolean): Parsed {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8)
    return parseJpeg(bytes, complete);
  if (bytes.length >= 8 && PNG_SIGNATURE.every((byte, i) => bytes[i] === byte)) {
    return parsePng(bytes, complete);
  }
  return bytes.length < 8 && !complete ? "more" : null;
}

/** Reads the header from the file's first 256 KiB, then its first 16 MiB if it must. */
export async function readImageHeader(file: Blob): Promise<ImageHeader | null> {
  for (const size of [1 << 18, 1 << 24]) {
    const bytes = new Uint8Array(await file.slice(0, size).arrayBuffer());
    const parsed = parseImageHeader(bytes, size >= file.size);
    if (parsed !== "more") return parsed;
  }
  return null;
}

/**
 * The file with its EXIF orientation set to none, without copying its bytes. Chrome decodes a
 * region of an EXIF-turned JPEG from the wrong pixels, so regions are read from this copy in
 * stored pixels and turned by the caller.
 */
export function withoutOrientation(file: Blob, header: ImageHeader): Blob {
  const field = header.orientationField;
  if (field === null) return file;
  const one = new Uint8Array(field.littleEndian ? [1, 0] : [0, 1]);
  return new Blob([file.slice(0, field.offset), one, file.slice(field.offset + 2)], {
    type: file.type,
  });
}
