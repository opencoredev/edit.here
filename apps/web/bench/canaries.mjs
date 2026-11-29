/**
 * Canary values seeded into every metadata slot of the bench fixtures, and the scorer that looks
 * for them in an exported file. Plain Node, no dependencies: the bench and the Vitest suite share it.
 */
import { inflateSync } from "node:zlib";

export const CANARY = {
  title: "LEAKCANARY-title",
  comment: "LEAKCANARY-comment",
  artist: "LEAKCANARY-artist",
  description: "LEAKCANARY-description",
  copyright: "LEAKCANARY-copyright",
  make: "LEAKCANARY-make",
  model: "LEAKCANARY-model",
  software: "LEAKCANARY-software",
  serial: "LEAKCANARY-serial",
  xmp: "LEAKCANARY-xmp",
  icc: "LEAKCANARY-icc",
  trackName: "LEAKCANARY-track",
  subtitle: "LEAKCANARY-subtitle",
  sei: "LEAKCANARY-sei",
};

/**
 * Text that gives a value away on its own: every canary string, the seeded date in the forms
 * containers write it, the seeded GPS position, and the idents the fixtures' encoders (x264,
 * ffmpeg's AAC and Vorbis) write inside the encoded stream.
 */
const NEEDLES = [
  ...Object.entries(CANARY).map(([name, value]) => [name, value]),
  ["date", "1987-06-05"],
  ["date", "1987:06:05"],
  ["gps", "12.3456"],
  ["gps", "078.9012"],
  ["gps", "12,20.736"],
  ["encoder", "x264 - core"],
  ["encoder", "Lavc"],
];

function encodings(text) {
  const utf16le = Buffer.from(text, "utf16le");
  const utf16be = Buffer.from(utf16le);
  utf16be.swap16();
  return [Buffer.from(text, "latin1"), utf16le, utf16be];
}

/** Each zlib stream inside \`bytes\`, inflated (PNG iCCP/zTXt/iTXt and similar). */
function inflatedStreams(bytes) {
  const found = [];
  for (let i = 0; i + 2 <= bytes.length; i++) {
    const cmf = bytes[i];
    const flg = bytes[i + 1];
    if (cmf !== 0x78 || ((cmf << 8) | flg) % 31 !== 0) continue;
    try {
      found.push(inflateSync(bytes.subarray(i)));
    } catch {
      // Not a stream after all.
    }
  }
  return found;
}

/** Metadata containers present in an image, by format. Their mere presence counts as a leak. */
export function imageMetadataBlocks(bytes) {
  const blocks = [];
  if (bytes[0] === 0x89 && bytes.toString("latin1", 1, 4) === "PNG") {
    for (let at = 8; at + 8 <= bytes.length;) {
      const length = bytes.readUInt32BE(at);
      const type = bytes.toString("latin1", at + 4, at + 8);
      if (["iCCP", "tEXt", "zTXt", "iTXt", "eXIf", "tIME", "sRGB", "gAMA", "cHRM"].includes(type))
        blocks.push("png:" + type);
      at += 12 + length;
    }
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    for (let at = 2; at + 4 <= bytes.length && bytes[at] === 0xff;) {
      const marker = bytes[at + 1];
      if (marker === 0xda) break;
      const length = bytes.readUInt16BE(at + 2);
      const head = bytes.toString("latin1", at + 4, at + 4 + 30);
      if (marker === 0xe1 && head.startsWith("Exif")) blocks.push("jpeg:exif");
      else if (marker === 0xe1 && head.startsWith("http://ns.adobe.com/xap"))
        blocks.push("jpeg:xmp");
      else if (marker === 0xe2 && head.startsWith("ICC_PROFILE")) blocks.push("jpeg:icc");
      else if (marker === 0xed) blocks.push("jpeg:iptc");
      else if (marker === 0xfe) blocks.push("jpeg:comment");
      else if (marker >= 0xe1 && marker <= 0xef) blocks.push("jpeg:app" + (marker - 0xe0));
      at += 2 + length;
    }
  } else if (
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP"
  ) {
    for (let at = 12; at + 8 <= bytes.length;) {
      const type = bytes.toString("latin1", at, at + 4);
      const length = bytes.readUInt32LE(at + 4);
      if (["ICCP", "EXIF", "XMP "].includes(type)) blocks.push("webp:" + type.trim());
      at += 8 + length + (length % 2);
    }
  }
  return blocks;
}

/** Each ICC profile embedded in a PNG, JPEG or WebP, as bytes. */
export function iccPayloads(input) {
  const bytes = Buffer.from(input);
  const profiles = [];
  if (bytes[0] === 0x89 && bytes.toString("latin1", 1, 4) === "PNG") {
    for (let at = 8; at + 8 <= bytes.length;) {
      const length = bytes.readUInt32BE(at);
      if (bytes.toString("latin1", at + 4, at + 8) === "iCCP") {
        const data = bytes.subarray(at + 8, at + 8 + length);
        profiles.push(inflateSync(data.subarray(data.indexOf(0) + 2)));
      }
      at += 12 + length;
    }
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    const chunks = [];
    for (let at = 2; at + 4 <= bytes.length && bytes[at] === 0xff;) {
      const marker = bytes[at + 1];
      if (marker === 0xda) break;
      const length = bytes.readUInt16BE(at + 2);
      if (marker === 0xe2 && bytes.toString("latin1", at + 4, at + 15) === "ICC_PROFILE")
        chunks.push(bytes.subarray(at + 4 + 14, at + 2 + length));
      at += 2 + length;
    }
    if (chunks.length > 0) profiles.push(Buffer.concat(chunks));
  } else if (
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP"
  ) {
    for (let at = 12; at + 8 <= bytes.length;) {
      const length = bytes.readUInt32LE(at + 4);
      if (bytes.toString("latin1", at, at + 4) === "ICCP")
        profiles.push(bytes.subarray(at + 8, at + 8 + length));
      at += 8 + length + (length % 2);
    }
  }
  return profiles;
}

const ICC_BLOCKS = new Set(["png:iCCP", "jpeg:icc", "webp:ICCP"]);

/** The description of each embedded ICC profile, for the report. */
export function iccDescriptions(input) {
  const bytes = Buffer.from(input);
  const found = [];
  for (let at = bytes.indexOf("desc"); at !== -1; at = bytes.indexOf("desc", at + 4)) {
    if (at + 12 > bytes.length || bytes.readUInt32BE(at + 4) !== 0) continue;
    const length = bytes.readUInt32BE(at + 8);
    if (length > 0 && length < 256 && at + 12 + length <= bytes.length)
      found.push(bytes.toString("latin1", at + 12, at + 12 + length - 1));
  }
  for (let at = bytes.indexOf("mluc"); at !== -1; at = bytes.indexOf("mluc", at + 4)) {
    if (at + 28 > bytes.length || bytes.readUInt32BE(at + 4) !== 0) continue;
    const length = bytes.readUInt32BE(at + 20);
    const offset = bytes.readUInt32BE(at + 24);
    if (length === 0 || length % 2 !== 0 || at + offset + length > bytes.length) continue;
    const text = Buffer.from(bytes.subarray(at + offset, at + offset + length));
    found.push(text.swap16().toString("utf16le"));
  }
  return found;
}

const SEEDED_YEAR = 1987;

/** Creation and modification times in MP4/MOV mvhd, tkhd and mdhd boxes that fall in the seeded year. */
function isoBmffDates(bytes) {
  const found = [];
  const epoch1904 = Date.UTC(1904, 0, 1);
  const walk = (start, end) => {
    for (let at = start; at + 8 <= end;) {
      let size = bytes.readUInt32BE(at);
      const type = bytes.toString("latin1", at + 4, at + 8);
      let header = 8;
      if (size === 1 && at + 16 <= end) {
        size = Number(bytes.readBigUInt64BE(at + 8));
        header = 16;
      } else if (size === 0) {
        size = end - at;
      }
      if (size < header || at + size > end) return;
      if (["moov", "trak", "mdia"].includes(type)) walk(at + header, at + size);
      if (["mvhd", "tkhd", "mdhd"].includes(type)) {
        const body = at + header;
        const v1 = bytes[body] === 1;
        const times = v1
          ? [bytes.readBigUInt64BE(body + 4), bytes.readBigUInt64BE(body + 12)].map(Number)
          : [bytes.readUInt32BE(body + 4), bytes.readUInt32BE(body + 8)];
        for (const seconds of times) {
          if (new Date(epoch1904 + seconds * 1000).getUTCFullYear() === SEEDED_YEAR)
            found.push("date:" + type);
        }
      }
      at += size;
    }
  };
  walk(0, bytes.length);
  return found;
}

/** A Matroska/WebM DateUTC (ID 0x4461, 8-byte ns since 2001) in the seeded year. */
function matroskaDates(bytes) {
  const found = [];
  const epoch2001 = Date.UTC(2001, 0, 1);
  for (
    let at = bytes.indexOf(Buffer.from([0x44, 0x61, 0x88]));
    at !== -1;
    at = bytes.indexOf(Buffer.from([0x44, 0x61, 0x88]), at + 1)
  ) {
    if (at + 11 > bytes.length) break;
    const ns = bytes.readBigInt64BE(at + 3);
    if (new Date(epoch2001 + Number(ns / 1_000_000n)).getUTCFullYear() === SEEDED_YEAR)
      found.push("date:DateUTC");
  }
  return found;
}

/**
 * What of the seeded metadata survives in \`bytes\`: each needle found in the raw bytes or inside
 * any zlib stream, in Latin-1, UTF-16LE or UTF-16BE, plus every image metadata block present.
 * An ICC profile counts unless it is byte for byte one of \`allowedIcc\`: the profiles the same
 * browser writes when it encodes a blank canvas.
 */
export function findLeaks(input, { allowedIcc = [] } = {}) {
  const bytes = Buffer.from(input);
  const haystacks = [bytes, ...inflatedStreams(bytes)];
  const leaks = new Set();
  for (const [kind, text] of NEEDLES) {
    for (const needle of encodings(text)) {
      if (haystacks.some((h) => h.includes(needle))) leaks.add(kind + ":" + text);
    }
  }
  for (const block of imageMetadataBlocks(bytes)) {
    if (!ICC_BLOCKS.has(block)) leaks.add("block:" + block);
  }
  for (const profile of iccPayloads(bytes)) {
    if (!allowedIcc.some((allowed) => Buffer.compare(Buffer.from(allowed), profile) === 0))
      leaks.add("block:icc-profile");
  }
  for (const date of [...isoBmffDates(bytes), ...matroskaDates(bytes)]) leaks.add(date);
  return [...leaks];
}
