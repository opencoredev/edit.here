/**
 * The color space a picture is edited and exported in, from what its file declares. The browser
 * decodes wide-gamut colors into the bitmap; drawn on an sRGB canvas they would be clipped, so a
 * picture whose file reaches past sRGB is drawn on Display P3 canvases instead.
 */
import { readColorDeclaration, workingColorSpace, type WorkingColorSpace } from "@edit-here/core";

/** Enough of a file to reach its color declaration, which comes before the image data. */
const HEAD_BYTES = 1 << 20;
/** Profiles are a few kilobytes; a stream that inflates past this is cut off there. */
const MAX_PROFILE_BYTES = 1 << 20;

export async function sourceColorSpace(file: Blob): Promise<WorkingColorSpace> {
  const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
  const declaration = readColorDeclaration(head);
  if (declaration.kind !== "deflated-icc") return workingColorSpace(declaration);
  // A profile that doesn't inflate is one the browser can't use either: it shows sRGB.
  const profile = await inflate(declaration.zlib).catch(() => null);
  return profile === null ? "srgb" : workingColorSpace({ kind: "icc", profile });
}

/** Inflates a zlib stream, up to `MAX_PROFILE_BYTES`. */
async function inflate(zlib: Uint8Array): Promise<Uint8Array> {
  const reader = new Blob([zlib.slice()])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"))
    .getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  while (length < MAX_PROFILE_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    length += value.length;
  }
  await reader.cancel();
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
