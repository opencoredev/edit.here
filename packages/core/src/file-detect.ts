import { Effect } from "effect";
import { UnsupportedFileError } from "./errors";
import type { FileLike, MediaKind } from "./types";

const EXTENSION_KINDS: Readonly<Record<string, MediaKind>> = {
  png: "image",
  jpg: "image",
  jpeg: "image",
  webp: "image",
  gif: "image",
  avif: "image",
  bmp: "image",
  heic: "image",
  heif: "image",
  mp4: "video",
  webm: "video",
  mov: "video",
  mkv: "video",
  m4v: "video",
};

export const SUPPORTED_EXTENSIONS: readonly string[] = Object.keys(EXTENSION_KINDS);

const IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/bmp",
  "image/heic",
  "image/heif",
] as const;

/**
 * Value for an `<input type="file" accept>` attribute. Images are listed by type rather than
 * `image/*`, which would offer SVGs that detection then refuses.
 */
export const FILE_INPUT_ACCEPT = [
  ...IMAGE_MIME_TYPES,
  "video/*",
  ...SUPPORTED_EXTENSIONS.map((ext) => `.${ext}`),
].join(",");

/** SVG is an image MIME type but a document format the raster editor can't open safely. */
const REFUSED_MIME_TYPE = "image/svg+xml";

function mimeEssence(mimeType: string): string {
  if (mimeType === "") return "";
  const lower = mimeType.toLowerCase();
  const semicolon = lower.indexOf(";");
  return (semicolon < 0 ? lower : lower.slice(0, semicolon)).trim();
}

function kindFromMimeType(type: string): MediaKind | null {
  if (type.startsWith("image/")) return "image";
  if (type.startsWith("video/")) return "video";
  return null;
}

function kindFromExtension(fileName: string): MediaKind | null {
  const dot = fileName.lastIndexOf(".");
  if (dot < 0 || dot === fileName.length - 1) return null;
  const ext = fileName.slice(dot + 1).toLowerCase();
  return EXTENSION_KINDS[ext] ?? null;
}

/**
 * Pure detection: MIME type first, then file extension (pasted files often lack a MIME type). An
 * SVG type refuses the file outright, so a raster-looking name can't overrule it.
 */
export function detectMediaKindSync(file: FileLike): MediaKind | null {
  const type = mimeEssence(file.type);
  if (type === REFUSED_MIME_TYPE) return null;
  return kindFromMimeType(type) ?? kindFromExtension(file.name);
}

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

export function detectMediaKind(file: FileLike): Effect.Effect<MediaKind, UnsupportedFileError> {
  const kind = detectMediaKindSync(file);
  return kind === null
    ? Effect.fail(new UnsupportedFileError({ fileName: file.name, mimeType: file.type }))
    : Effect.succeed(kind);
}
