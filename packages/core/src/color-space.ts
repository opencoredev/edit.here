/**
 * Reads how an image file declares its colors (an ICC profile, PNG color chunks, a CICP code
 * point) and picks the canvas color space that holds them: sRGB, or Display P3 when the file's
 * gamut reaches past sRGB. The browser decodes and converts the pixels; this only decides how
 * wide the canvases they are drawn on must be, so a photo in a wide space keeps its colors.
 */

/** The canvas color spaces a picture is edited and exported in. */
export type WorkingColorSpace = "srgb" | "display-p3";

/** What a file's header says about its colors. PNG profiles arrive still zlib-compressed. */
export type ColorDeclaration =
  | { readonly kind: "none" }
  /** PNG `sRGB` chunk. */
  | { readonly kind: "srgb" }
  | { readonly kind: "icc"; readonly profile: Uint8Array }
  /** PNG `iCCP`: the zlib stream of the profile. */
  | { readonly kind: "deflated-icc"; readonly zlib: Uint8Array }
  /** PNG `cICP` or an ISO-BMFF `nclx` color box: ITU-T H.273 code points. */
  | { readonly kind: "cicp"; readonly primaries: number; readonly transfer: number }
  /** PNG `cHRM`: white, red, green and blue x/y. */
  | { readonly kind: "chromaticities"; readonly xy: readonly number[] };

const NONE: ColorDeclaration = { kind: "none" };

/** ITU-T H.273 color primaries code points that mean sRGB: BT.709, and unspecified. */
const SRGB_PRIMARIES: ReadonlySet<number> = new Set([1, 2]);

/** sRGB's colorants adapted to D50, as ICC profiles store them (rXYZ, gXYZ, bXYZ). */
const SRGB_COLORANTS = [
  [0.4361, 0.2225, 0.0139],
  [0.3851, 0.7169, 0.0971],
  [0.1431, 0.0606, 0.7141],
] as const;
/** Different sRGB profiles round their colorants differently; real wide gamuts are far off. */
const COLORANT_TOLERANCE = 0.003;
/** Profile IDs of the ICC registry's sRGB v4 profiles, which describe sRGB with lookup tables only. */
const SRGB_PROFILE_IDS: ReadonlySet<string> = new Set([
  "34562abf994ccd066d2c5721d0d68c5d",
  "fc66337837e2886bfd72e9838228f1b8",
]);

/** sRGB's white, red, green and blue chromaticities, as a PNG cHRM chunk lists them. */
const SRGB_CHROMATICITIES = [0.3127, 0.329, 0.64, 0.33, 0.3, 0.6, 0.15, 0.06] as const;
const CHROMATICITY_TOLERANCE = 0.002;

function ascii(bytes: Uint8Array, at: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(at, at + length));
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** The color declaration in `head`, the first bytes of a JPEG, PNG, WebP, HEIF or AVIF file. */
export function readColorDeclaration(head: Uint8Array): ColorDeclaration {
  if (head[0] === 0xff && head[1] === 0xd8) return jpegDeclaration(head);
  if (head.length >= 8 && ascii(head, 1, 3) === "PNG") return pngDeclaration(head);
  if (head.length >= 12 && ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 4) === "WEBP") {
    return webpDeclaration(head);
  }
  if (head.length >= 8 && ascii(head, 4, 4) === "ftyp") return isoBmffDeclaration(head);
  return NONE;
}

/** JPEG: the APP2 `ICC_PROFILE` segments, joined in their sequence order. */
function jpegDeclaration(bytes: Uint8Array): ColorDeclaration {
  const parts = new Map<number, Uint8Array>();
  let at = 2;
  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at++;
      continue;
    }
    if (marker === 0xda || marker === 0xd9) break;
    const end = at + 2 + ((bytes[at + 2]! << 8) | bytes[at + 3]!);
    if (end > bytes.length) break;
    if (marker === 0xe2 && end - at >= 18 && ascii(bytes, at + 4, 12) === "ICC_PROFILE\0") {
      parts.set(bytes[at + 16]!, bytes.subarray(at + 18, end));
    }
    at = end;
  }
  if (parts.size === 0) return NONE;
  const ordered = [...parts.entries()].toSorted(([a], [b]) => a - b).map(([, part]) => part);
  return { kind: "icc", profile: concat(ordered) };
}

/** PNG: `cICP` wins over `iCCP`, which wins over `sRGB`, which wins over `cHRM`. */
function pngDeclaration(bytes: Uint8Array): ColorDeclaration {
  const data = view(bytes);
  const found = new Map<string, Uint8Array>();
  for (let at = 8; at + 8 <= bytes.length;) {
    const length = data.getUint32(at);
    const type = ascii(bytes, at + 4, 4);
    if (type === "IDAT" || type === "IEND") break;
    const end = at + 12 + length;
    if (end > bytes.length) break;
    if (!found.has(type)) found.set(type, bytes.subarray(at + 8, at + 8 + length));
    at = end;
  }
  const cicp = found.get("cICP");
  if (cicp !== undefined && cicp.length >= 4) {
    return { kind: "cicp", primaries: cicp[0]!, transfer: cicp[1]! };
  }
  const iccp = found.get("iCCP");
  if (iccp !== undefined) {
    const nameEnd = iccp.indexOf(0);
    // Compression method 0 (zlib) is the only one PNG defines.
    if (nameEnd > 0 && iccp[nameEnd + 1] === 0) {
      return { kind: "deflated-icc", zlib: iccp.subarray(nameEnd + 2) };
    }
  }
  if (found.has("sRGB")) return { kind: "srgb" };
  const chrm = found.get("cHRM");
  if (chrm !== undefined && chrm.length === 32) {
    const chunk = view(chrm);
    const xy = Array.from({ length: 8 }, (_, i) => chunk.getUint32(i * 4) / 100_000);
    return { kind: "chromaticities", xy };
  }
  return NONE;
}

/** WebP: the `ICCP` chunk of an extended file. */
function webpDeclaration(bytes: Uint8Array): ColorDeclaration {
  const data = view(bytes);
  for (let at = 12; at + 8 <= bytes.length;) {
    const size = data.getUint32(at + 4, true);
    const end = at + 8 + size + (size & 1);
    if (ascii(bytes, at, 4) === "ICCP") {
      return end - (size & 1) <= bytes.length
        ? { kind: "icc", profile: bytes.subarray(at + 8, at + 8 + size) }
        : NONE;
    }
    at = end;
  }
  return NONE;
}

type Box = { readonly type: string; readonly body: Uint8Array };

/** The boxes in `bytes`, stopping at one that runs past the end. */
function boxes(bytes: Uint8Array): Box[] {
  const data = view(bytes);
  const out: Box[] = [];
  for (let at = 0; at + 8 <= bytes.length;) {
    let size = data.getUint32(at);
    let header = 8;
    if (size === 1) {
      if (at + 16 > bytes.length) break;
      size = Number(data.getBigUint64(at + 8));
      header = 16;
    } else if (size === 0) {
      size = bytes.length - at;
    }
    if (size < header || at + size > bytes.length) break;
    out.push({ type: ascii(bytes, at + 4, 4), body: bytes.subarray(at + header, at + size) });
    at += size;
  }
  return out;
}

/**
 * HEIF and AVIF: the `colr` property of the primary item (`pitm`, through `ipma`), or the
 * first `colr` in `ipco` when the associations can't be read.
 */
function isoBmffDeclaration(bytes: Uint8Array): ColorDeclaration {
  const meta = boxes(bytes).find((box) => box.type === "meta");
  if (meta === undefined || meta.body.length < 4) return NONE;
  const inMeta = boxes(meta.body.subarray(4));
  const iprp = inMeta.find((box) => box.type === "iprp");
  if (iprp === undefined) return NONE;
  const inIprp = boxes(iprp.body);
  const ipco = inIprp.find((box) => box.type === "ipco");
  if (ipco === undefined) return NONE;
  const properties = boxes(ipco.body);
  const primaryColor = primaryProperties(inMeta, inIprp)
    .map((index) => properties[index - 1])
    .find((box) => box?.type === "colr");
  const colr = primaryColor ?? properties.find((box) => box.type === "colr");
  return colr === undefined ? NONE : colrDeclaration(colr.body);
}

/** 1-based `ipco` indexes of the primary item's properties, or none when unreadable. */
function primaryProperties(inMeta: readonly Box[], inIprp: readonly Box[]): number[] {
  const pitm = inMeta.find((box) => box.type === "pitm");
  const ipma = inIprp.find((box) => box.type === "ipma");
  if (pitm === undefined || ipma === undefined || pitm.body.length < 6) return [];
  const primary = pitm.body[0] === 0 ? view(pitm.body).getUint16(4) : view(pitm.body).getUint32(4);
  const body = ipma.body;
  const data = view(body);
  const version = body[0]!;
  const wideIndex = (body[3]! & 1) === 1;
  if (body.length < 8) return [];
  const count = data.getUint32(4);
  let at = 8;
  for (let entry = 0; entry < count; entry++) {
    const idBytes = version < 1 ? 2 : 4;
    if (at + idBytes + 1 > body.length) return [];
    const item = idBytes === 2 ? data.getUint16(at) : data.getUint32(at);
    at += idBytes;
    const associations = body[at]!;
    at += 1;
    const indexes: number[] = [];
    for (let i = 0; i < associations; i++) {
      if (at + (wideIndex ? 2 : 1) > body.length) return [];
      indexes.push(wideIndex ? data.getUint16(at) & 0x7fff : body[at]! & 0x7f);
      at += wideIndex ? 2 : 1;
    }
    if (item === primary) return indexes;
  }
  return [];
}

function colrDeclaration(body: Uint8Array): ColorDeclaration {
  if (body.length < 4) return NONE;
  const type = ascii(body, 0, 4);
  if (type === "nclx" && body.length >= 8) {
    return { kind: "cicp", primaries: view(body).getUint16(4), transfer: view(body).getUint16(6) };
  }
  if (type === "prof" || type === "rICC") return { kind: "icc", profile: body.subarray(4) };
  return NONE;
}

/** An ICC profile's colorants (rXYZ, gXYZ, bXYZ), or null when it has none to read. */
function iccColorants(profile: Uint8Array): number[][] | null {
  if (profile.length < 132) return null;
  const data = view(profile);
  const count = data.getUint32(128);
  const colorants = new Map<string, number[]>();
  for (let i = 0; i < count; i++) {
    const entry = 132 + i * 12;
    if (entry + 12 > profile.length) return null;
    const signature = ascii(profile, entry, 4);
    if (signature !== "rXYZ" && signature !== "gXYZ" && signature !== "bXYZ") continue;
    const offset = data.getUint32(entry + 4);
    if (offset + 20 > profile.length || ascii(profile, offset, 4) !== "XYZ ") return null;
    colorants.set(
      signature,
      [0, 1, 2].map((c) => data.getInt32(offset + 8 + c * 4) / 65_536),
    );
  }
  const r = colorants.get("rXYZ");
  const g = colorants.get("gXYZ");
  const b = colorants.get("bXYZ");
  return r === undefined || g === undefined || b === undefined ? null : [r, g, b];
}

/**
 * The working space for an ICC profile. An RGB profile whose colorants are sRGB's, or one of the
 * registry's sRGB v4 profiles, stays in sRGB whatever its tone curve; any other RGB profile,
 * including one with only lookup tables, needs Display P3. Gray and other profiles stay in sRGB, which holds every gray.
 */
export function iccWorkingColorSpace(profile: Uint8Array): WorkingColorSpace {
  if (profile.length < 132 || ascii(profile, 16, 4) !== "RGB ") return "srgb";
  const id = Array.from(profile.subarray(84, 100), (b) => b.toString(16).padStart(2, "0")).join("");
  if (SRGB_PROFILE_IDS.has(id)) return "srgb";
  const colorants = iccColorants(profile);
  if (colorants === null) return "display-p3";
  const srgb = colorants.every((xyz, i) =>
    xyz.every((v, c) => Math.abs(v - SRGB_COLORANTS[i]![c]!) <= COLORANT_TOLERANCE),
  );
  return srgb ? "srgb" : "display-p3";
}

/** The working space for a declaration. Profiles still compressed must be inflated first. */
export function workingColorSpace(
  declaration: Exclude<ColorDeclaration, { readonly kind: "deflated-icc" }>,
): WorkingColorSpace {
  switch (declaration.kind) {
    case "none":
    case "srgb":
      return "srgb";
    case "icc":
      return iccWorkingColorSpace(declaration.profile);
    case "cicp":
      return SRGB_PRIMARIES.has(declaration.primaries) ? "srgb" : "display-p3";
    case "chromaticities": {
      const srgb = declaration.xy.every(
        (v, i) => Math.abs(v - SRGB_CHROMATICITIES[i]!) <= CHROMATICITY_TOLERANCE,
      );
      return srgb ? "srgb" : "display-p3";
    }
    default: {
      const _exhaustive: never = declaration;
      return _exhaustive;
    }
  }
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
