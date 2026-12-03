/**
 * Canvas encoders tag every JPEG and WebP with an sRGB ICC profile, about 470 bytes. Untagged
 * images are read as sRGB everywhere, so dropping the profile leaves the picture exactly as it was.
 */

type Bytes = Uint8Array<ArrayBuffer>;

const ICC_SIGNATURE = "ICC_PROFILE\0";
const VP8X_ICC = 0x20;
const VP8X_OTHER_FEATURES = 0x1e;

function ascii(bytes: Bytes, at: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(at, at + length));
}

/** The JPEG without its APP2 ICC profile segments, or null when it has none or is malformed. */
function jpegWithoutProfile(bytes: Bytes): Bytes | null {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  const kept: Bytes[] = [bytes.subarray(0, 2)];
  let dropped = false;
  let at = 2;
  // Segments up to the scan carry a two-byte length; the scan and everything after it is kept.
  // A marker may be preceded by 0xFF fill bytes, which carry nothing and are dropped.
  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    if (bytes[at + 1] === 0xff) {
      at++;
      continue;
    }
    if (bytes[at + 1] === 0xda) break;
    const end = at + 2 + ((bytes[at + 2]! << 8) | bytes[at + 3]!);
    if (end > bytes.length) return null;
    if (bytes[at + 1] === 0xe2 && ascii(bytes, at + 4, ICC_SIGNATURE.length) === ICC_SIGNATURE) {
      dropped = true;
    } else {
      kept.push(bytes.subarray(at, end));
    }
    at = end;
  }
  if (!dropped) return null;
  kept.push(bytes.subarray(at));
  return concat(kept);
}

/**
 * The WebP without its ICCP chunk, or null when it has none. Without the profile an opaque still
 * image needs no extended header either, so the VP8X chunk goes too. A file whose chunks don't
 * exactly fill its RIFF size is left as it is.
 */
function webpWithoutProfile(bytes: Bytes): Bytes | null {
  if (bytes.length < 12 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (view.getUint32(4, true) + 8 !== bytes.length) return null;
  const chunks: { type: string; bytes: Bytes }[] = [];
  for (let at = 12; at < bytes.length;) {
    if (at + 8 > bytes.length) return null;
    const size = view.getUint32(at + 4, true);
    const end = at + 8 + size + (size & 1);
    if (end > bytes.length) return null;
    chunks.push({ type: ascii(bytes, at, 4), bytes: bytes.subarray(at, end) });
    at = end;
  }
  if (!chunks.some((chunk) => chunk.type === "ICCP")) return null;
  const rest = chunks.filter((chunk) => chunk.type !== "ICCP");
  const header = rest[0];
  if (header?.type !== "VP8X" || header.bytes.length < 18) return null;
  const flags = header.bytes[8]! & ~VP8X_ICC;
  const simple = (flags & VP8X_OTHER_FEATURES) === 0 && rest.length === 2;
  const parts: Bytes[] = [];
  if (!simple) {
    const extended = header.bytes.slice();
    extended[8] = flags;
    parts.push(extended);
  }
  for (const chunk of rest.slice(1)) parts.push(chunk.bytes);
  const body = concat(parts);
  const riff = new Uint8Array(12);
  riff.set(bytes.subarray(0, 12));
  new DataView(riff.buffer).setUint32(4, body.length + 4, true);
  return concat([riff, body]);
}

function concat(parts: readonly Bytes[]): Bytes {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** The encoded JPEG or WebP without the color profile the canvas encoder added. */
export async function withoutColorProfile(blob: Blob): Promise<Blob> {
  if (blob.type !== "image/jpeg" && blob.type !== "image/webp") return blob;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const stripped =
    blob.type === "image/jpeg" ? jpegWithoutProfile(bytes) : webpWithoutProfile(bytes);
  return stripped === null ? blob : new Blob([stripped], { type: blob.type });
}
