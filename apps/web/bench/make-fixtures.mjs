#!/usr/bin/env node
/**
 * Builds the metadata-leak fixtures in bench/fixtures/: small images and videos that carry a
 * canary in every metadata slot a camera, phone or editor writes. Run it only to change the
 * fixtures; the committed files are what the bench and the tests read.
 *
 *   node apps/web/bench/make-fixtures.mjs   (needs ffmpeg on PATH)
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { CANARY } from "./canaries.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);
const out = path.join(here, "fixtures");
mkdirSync(out, { recursive: true });
const scratch = mkdtempSync(path.join(tmpdir(), "metadata-fixtures-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

const ascii = (text) => Buffer.from(text, "latin1");
const u16 = (n) => {
  const b = Buffer.alloc(2);
  b.writeUInt16BE(n);
  return b;
};
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const s15 = (n) => {
  const b = Buffer.alloc(4);
  b.writeInt32BE(Math.round(n * 65536));
  return b;
};
const pad4 = (buf) => Buffer.concat([buf, Buffer.alloc((4 - (buf.length % 4)) % 4)]);

function ffmpeg(args) {
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], {
    stdio: "inherit",
  });
}

// ---------------------------------------------------------------------------------------------
// ICC: a valid v2 RGB matrix/TRC profile with sRGB primaries and a linear (gamma 1.0) curve, its
// description and copyright set to canaries. The linear curve makes a mid-gray pixel decode much
// lighter than its stored value, which shows whether the browser applied the profile.

function iccProfile() {
  const text = (value) => Buffer.concat([ascii("text"), Buffer.alloc(4), ascii(value + "\0")]);
  const desc = (value) =>
    Buffer.concat([
      ascii("desc"),
      Buffer.alloc(4),
      u32(value.length + 1),
      ascii(value + "\0"),
      Buffer.alloc(4 + 4 + 2 + 1 + 67),
    ]);
  const xyz = (x, y, z) => Buffer.concat([ascii("XYZ "), Buffer.alloc(4), s15(x), s15(y), s15(z)]);
  const curve = Buffer.concat([ascii("curv"), Buffer.alloc(4), u32(1), u16(0x0100)]);
  const tags = [
    ["desc", desc(CANARY.icc)],
    ["cprt", text(CANARY.copyright)],
    ["wtpt", xyz(0.9642, 1, 0.8249)],
    ["rXYZ", xyz(0.4361, 0.2225, 0.0139)],
    ["gXYZ", xyz(0.3851, 0.7169, 0.0971)],
    ["bXYZ", xyz(0.1431, 0.0606, 0.7141)],
    ["rTRC", curve],
    ["gTRC", curve],
    ["bTRC", curve],
  ];
  const tableSize = 4 + tags.length * 12;
  let offset = 128 + tableSize;
  const table = [u32(tags.length)];
  const data = [];
  for (const [sig, body] of tags) {
    table.push(ascii(sig), u32(offset), u32(body.length));
    const padded = pad4(body);
    data.push(padded);
    offset += padded.length;
  }
  const header = Buffer.alloc(128);
  header.writeUInt32BE(offset, 0);
  header.writeUInt32BE(0x02100000, 8);
  header.write("mntr", 12, "latin1");
  header.write("RGB ", 16, "latin1");
  header.write("XYZ ", 20, "latin1");
  [1987, 6, 5, 4, 3, 2].forEach((v, i) => header.writeUInt16BE(v, 24 + i * 2));
  header.write("acsp", 36, "latin1");
  s15(0.9642).copy(header, 68);
  s15(1).copy(header, 72);
  s15(0.8249).copy(header, 76);
  return Buffer.concat([header, ...table, ...data]);
}

// ---------------------------------------------------------------------------------------------
// EXIF: a little-endian TIFF block with camera, owner, date, serial and GPS fields.

function ifdSize(entries) {
  return 2 + entries.length * 12 + 4;
}

function exifTiff() {
  const ASCII = 2;
  const SHORT = 3;
  const LONG = 4;
  const RATIONAL = 5;
  const UNDEFINED = 7;
  const asciiValue = (s) => ({ type: ASCII, count: s.length + 1, bytes: ascii(s + "\0") });
  const rationals = (pairs) => {
    const b = Buffer.alloc(pairs.length * 8);
    pairs.forEach(([n, d], i) => {
      b.writeUInt32LE(n, i * 8);
      b.writeUInt32LE(d, i * 8 + 4);
    });
    return { type: RATIONAL, count: pairs.length, bytes: b };
  };
  const short = (n) => {
    const b = Buffer.alloc(2);
    b.writeUInt16LE(n);
    return { type: SHORT, count: 1, bytes: b };
  };
  const long = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return { type: LONG, count: 1, bytes: b };
  };
  const date = "1987:06:05 04:03:02";
  // Laid out in order: IFD0, Exif IFD, GPS IFD, then every value too big for its entry.
  const ifds = {
    ifd0: [
      [0x010e, asciiValue(CANARY.description)],
      [0x010f, asciiValue(CANARY.make)],
      [0x0110, asciiValue(CANARY.model)],
      [0x0112, short(1)],
      [0x0131, asciiValue(CANARY.software)],
      [0x0132, asciiValue(date)],
      [0x013b, asciiValue(CANARY.artist)],
      [0x8298, asciiValue(CANARY.copyright)],
      [0x8769, "exif"],
      [0x8825, "gps"],
    ],
    exif: [
      [0x9003, asciiValue(date)],
      [
        0x9286,
        {
          type: UNDEFINED,
          count: 8 + CANARY.comment.length,
          bytes: Buffer.concat([ascii("ASCII\0\0\0"), ascii(CANARY.comment)]),
        },
      ],
      [0xa431, asciiValue(CANARY.serial)],
    ],
    gps: [
      [0x0000, { type: 1, count: 4, bytes: Buffer.from([2, 2, 0, 0]) }],
      [0x0001, asciiValue("N")],
      [
        0x0002,
        rationals([
          [12, 1],
          [20, 1],
          [4416, 100],
        ]),
      ],
      [0x0003, asciiValue("W")],
      [
        0x0004,
        rationals([
          [78, 1],
          [54, 1],
          [432, 100],
        ]),
      ],
    ],
  };
  const start = { ifd0: 8 };
  start.exif = start.ifd0 + ifdSize(ifds.ifd0);
  start.gps = start.exif + ifdSize(ifds.exif);
  let dataOffset = start.gps + ifdSize(ifds.gps);
  const blocks = [];
  const extra = [];
  for (const name of ["ifd0", "exif", "gps"]) {
    const entries = ifds[name];
    const b = Buffer.alloc(ifdSize(entries));
    b.writeUInt16LE(entries.length, 0);
    entries.forEach(([tag, value], i) => {
      const at = 2 + i * 12;
      const resolved = typeof value === "string" ? long(start[value]) : value;
      b.writeUInt16LE(tag, at);
      b.writeUInt16LE(resolved.type, at + 2);
      b.writeUInt32LE(resolved.count, at + 4);
      if (resolved.bytes.length <= 4) {
        resolved.bytes.copy(b, at + 8);
      } else {
        b.writeUInt32LE(dataOffset, at + 8);
        const padded =
          resolved.bytes.length % 2 === 0
            ? resolved.bytes
            : Buffer.concat([resolved.bytes, Buffer.alloc(1)]);
        extra.push(padded);
        dataOffset += padded.length;
      }
    });
    blocks.push(b);
  }
  return Buffer.concat([ascii("II*\0"), u32le(8), ...blocks, ...extra]);
}

function u32le(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}

function xmpPacket() {
  return ascii(
    '<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>' +
      '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
      '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:xmp="http://ns.adobe.com/xap/1.0/">' +
      '<dc:title><rdf:Alt><rdf:li xml:lang="x-default">' +
      CANARY.xmp +
      "</rdf:li></rdf:Alt></dc:title>" +
      "<dc:creator><rdf:Seq><rdf:li>" +
      CANARY.artist +
      "</rdf:li></rdf:Seq></dc:creator>" +
      "<xmp:CreateDate>1987-06-05T04:03:02</xmp:CreateDate>" +
      "<exif:GPSLatitude>12,20.736N</exif:GPSLatitude><exif:GPSLongitude>78,54.072W</exif:GPSLongitude>" +
      '</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>',
  );
}

// ---------------------------------------------------------------------------------------------
// Images: a flat mid-gray base from ffmpeg, then every metadata block spliced in by hand.

const GRAY = "0x808080";

function baseImage(name, codecArgs) {
  const file = path.join(scratch, name);
  ffmpeg([
    "-f",
    "lavfi",
    "-i",
    "color=c=" + GRAY + ":s=64x48:d=1",
    "-frames:v",
    "1",
    ...codecArgs,
    file,
  ]);
  return readFileSync(file);
}

function crc32(buf) {
  let c;
  let crc = 0xffffffff;
  for (const byte of buf) {
    c = (crc ^ byte) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const body = Buffer.concat([ascii(type), data]);
  return Buffer.concat([u32(data.length), body, u32(crc32(body))]);
}

function makePng() {
  const base = baseImage("base.png", ["-pix_fmt", "rgb24"]);
  const ihdrEnd = 8 + 8 + 13 + 4;
  const icc = iccProfile();
  const chunks = [
    pngChunk("iCCP", Buffer.concat([ascii("LEAKCANARY-iccp-name\0\0"), deflateSync(icc)])),
    pngChunk("tEXt", Buffer.concat([ascii("Title\0"), ascii(CANARY.title)])),
    pngChunk("tEXt", Buffer.concat([ascii("Author\0"), ascii(CANARY.artist)])),
    pngChunk("tEXt", Buffer.concat([ascii("Creation Time\0"), ascii("1987-06-05T04:03:02")])),
    pngChunk("zTXt", Buffer.concat([ascii("Comment\0\0"), deflateSync(ascii(CANARY.comment))])),
    pngChunk("iTXt", Buffer.concat([ascii("XML:com.adobe.xmp\0\0\0\0\0"), xmpPacket()])),
    pngChunk("eXIf", exifTiff()),
    pngChunk("tIME", Buffer.from([0x07, 0xc3, 6, 5, 4, 3, 2])),
  ];
  return Buffer.concat([base.subarray(0, ihdrEnd), ...chunks, base.subarray(ihdrEnd)]);
}

function jpegSegment(marker, data) {
  return Buffer.concat([Buffer.from([0xff, marker]), u16(data.length + 2), data]);
}

function makeJpeg() {
  const base = baseImage("base.jpg", ["-q:v", "2"]);
  const icc = iccProfile();
  const iptc = Buffer.concat([
    Buffer.from([0x1c, 0x02, 0x78]),
    u16(CANARY.comment.length),
    ascii(CANARY.comment),
    Buffer.from([0x1c, 0x02, 0x50]),
    u16(CANARY.artist.length),
    ascii(CANARY.artist),
  ]);
  const photoshop = Buffer.concat([
    ascii("Photoshop 3.0\0"),
    ascii("8BIM"),
    u16(0x0404),
    Buffer.from([0, 0]),
    u32(iptc.length),
    iptc,
    Buffer.alloc(iptc.length % 2),
  ]);
  const segments = [
    jpegSegment(0xe1, Buffer.concat([ascii("Exif\0\0"), exifTiff()])),
    jpegSegment(0xe1, Buffer.concat([ascii("http://ns.adobe.com/xap/1.0/\0"), xmpPacket()])),
    jpegSegment(0xe2, Buffer.concat([ascii("ICC_PROFILE\0"), Buffer.from([1, 1]), icc])),
    jpegSegment(0xed, photoshop),
    jpegSegment(0xfe, ascii(CANARY.comment)),
  ];
  // After SOI and ffmpeg's own JFIF APP0, before the image segments.
  const app0End = 2 + 2 + base.readUInt16BE(4);
  return Buffer.concat([base.subarray(0, app0End), ...segments, base.subarray(app0End)]);
}

function riffChunk(type, data) {
  const size = Buffer.alloc(4);
  size.writeUInt32LE(data.length);
  return Buffer.concat([ascii(type), size, data, Buffer.alloc(data.length % 2)]);
}

function makeWebp() {
  const base = baseImage("base.webp", ["-c:v", "libwebp", "-lossless", "0", "-q:v", "90"]);
  // A simple file: RIFF, WEBP, then one VP8 or VP8L chunk.
  const image = base.subarray(12, 12 + 8 + base.readUInt32LE(16) + (base.readUInt32LE(16) % 2));
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x20 | 0x08 | 0x04; // ICC, EXIF, XMP
  vp8x.writeUIntLE(64 - 1, 4, 3);
  vp8x.writeUIntLE(48 - 1, 7, 3);
  const body = Buffer.concat([
    ascii("WEBP"),
    riffChunk("VP8X", vp8x),
    riffChunk("ICCP", iccProfile()),
    image,
    riffChunk("EXIF", exifTiff()),
    riffChunk("XMP ", xmpPacket()),
  ]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(body.length);
  return Buffer.concat([ascii("RIFF"), size, body]);
}

// ---------------------------------------------------------------------------------------------
// Videos: 2 s at 30 fps with a keyframe every 0.5 s, so a trim from 1 s copies packets and one
// from 0.3 s re-encodes. Tags go in every place ffmpeg can write them, a canary subtitle track
// rides along as a non-primary track, and an XMP uuid box is appended to the MP4 and MOV files.

function srt() {
  const file = path.join(scratch, "canary.srt");
  writeFileSync(file, "1\n00:00:00,000 --> 00:00:02,000\n" + CANARY.subtitle + "\n");
  return file;
}

const commonTags = [
  "-metadata",
  "title=" + CANARY.title,
  "-metadata",
  "comment=" + CANARY.comment,
  "-metadata",
  "artist=" + CANARY.artist,
  "-metadata",
  "description=" + CANARY.description,
  "-metadata",
  "copyright=" + CANARY.copyright,
  "-metadata",
  "date=1987-06-05",
  "-metadata",
  "creation_time=1987-06-05T04:03:02Z",
  "-metadata",
  "location=+12.3456-078.9012/",
  "-metadata:s:v:0",
  "handler_name=" + CANARY.trackName,
  "-metadata:s:v:0",
  "title=" + CANARY.trackName,
  "-metadata:s:a:0",
  "handler_name=" + CANARY.trackName,
  "-metadata:s:a:0",
  "title=" + CANARY.trackName,
];

const sources = [
  "-f",
  "lavfi",
  "-i",
  "testsrc2=s=160x90:r=30:d=2",
  "-f",
  "lavfi",
  "-i",
  "sine=frequency=440:sample_rate=48000:duration=2",
];

function xmpBox() {
  const uuid = Buffer.from("BE7ACFCB97A942E89C71999491E3AFAC", "hex");
  const payload = Buffer.concat([uuid, xmpPacket()]);
  return Buffer.concat([u32(payload.length + 8), ascii("uuid"), payload]);
}

function makeVideo(name, args, appendXmp) {
  const file = path.join(scratch, name);
  ffmpeg([
    ...sources,
    "-i",
    srt(),
    "-map",
    "0:v",
    "-map",
    "1:a",
    "-map",
    "2:s",
    ...args,
    ...commonTags,
    "-t",
    "2",
    file,
  ]);
  const bytes = readFileSync(file);
  return appendXmp ? Buffer.concat([bytes, xmpBox()]) : bytes;
}

const h264 = [
  "-c:v",
  "libx264",
  "-pix_fmt",
  "yuv420p",
  "-g",
  "15",
  "-keyint_min",
  "15",
  "-sc_threshold",
  "0",
  "-bf",
  "0",
  // A camera-style SEI user-data message beside x264's own settings string.
  "-bsf:v",
  "h264_metadata=sei_user_data=086f3693-b7b3-4f2c-9653-21492feee5b8+" + CANARY.sei,
];

const vp9 = [
  "-c:v",
  "libvpx-vp9",
  "-g",
  "15",
  "-keyint_min",
  "15",
  "-b:v",
  "200k",
  "-deadline",
  "realtime",
];

const fixtures = {
  "canary.png": makePng(),
  "canary.jpg": makeJpeg(),
  "canary.webp": makeWebp(),
  "canary.mp4": makeVideo("canary.mp4", [...h264, "-c:a", "aac", "-c:s", "mov_text"], true),
  "canary-iphone.mov": makeVideo(
    "canary-iphone.mov",
    [
      ...h264,
      "-c:a",
      "aac",
      "-c:s",
      "mov_text",
      "-movflags",
      "use_metadata_tags",
      "-metadata",
      "com.apple.quicktime.location.ISO6709=+12.3456-078.9012+000.000/",
      "-metadata",
      "com.apple.quicktime.make=" + CANARY.make,
      "-metadata",
      "com.apple.quicktime.model=" + CANARY.model,
      "-metadata",
      "com.apple.quicktime.software=" + CANARY.software,
      "-metadata",
      "com.apple.quicktime.creationdate=1987-06-05T04:03:02+0000",
      "-metadata",
      "com.apple.quicktime.author=" + CANARY.artist,
    ],
    true,
  ),
  "canary.webm": makeVideo("canary.webm", [...vp9, "-c:a", "libopus", "-c:s", "webvtt"], false),
  // An AAC program config element in the codec setup, whose comment field carries ffmpeg's ident.
  "canary-pce.mp4": makeVideo(
    "canary-pce.mp4",
    [...h264, "-c:a", "aac", "-aac_pce", "1", "-c:s", "mov_text"],
    true,
  ),
  // Vorbis keeps a comment header (vendor and tags) in its codec setup.
  "canary-vorbis.webm": makeVideo(
    "canary-vorbis.webm",
    [...vp9, "-c:a", "libvorbis", "-c:s", "webvtt"],
    false,
  ),
};

for (const [name, bytes] of Object.entries(fixtures)) {
  writeFileSync(path.join(out, name), bytes);
  console.warn(name + ": " + bytes.length + " bytes");
}
