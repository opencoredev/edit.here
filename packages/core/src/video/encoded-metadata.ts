/**
 * Removes encoder and vendor data that rides inside encoded packets, where container tags don't
 * reach: H.264 SEI messages other than the ones a decoder needs (user data such as x264's
 * settings string, camera date and GPS on AVCHD/XAVC, registered ITU-T T.35 payloads, unknown
 * types), and the fill or data elements an AAC encoder puts at the start of a frame (ffmpeg's
 * "Lavc…" ident). A packet-copy export passes these through untouched.
 *
 * Works in place on an MP4 file and never changes a byte count, so every offset and size in the
 * file stays valid: a scrubbed SEI NAL keeps its length as filler_payload messages,
 * and a scrubbed AAC element keeps its length with zeroed payload bits. What can't be rewritten
 * that way (an SEI NAL that mixes needed messages with others, an AAC program config element and
 * its comment field) is reported, and that track must be re-encoded instead.
 */

export type EncodedMetadataScrub =
  /** Nothing left that carries source data; `scrubbed` counts the samples rewritten. */
  | { readonly kind: "clean"; readonly scrubbed: number }
  /** Something in `track` can't be rewritten in place; the caller must re-encode that track. */
  | { readonly kind: "unscrubbable"; readonly track: "video" | "audio"; readonly reason: string };

export type PacketScrub = "kept" | "scrubbed" | "unscrubbable";

const AVC_NAL_SEI = 6;
const SEI_FILLER_PAYLOAD = 3;
/**
 * SEI payload types that shape decoding or display and carry no free-form data: buffering
 * period, picture timing, pan-scan, recovery point, decoded reference marking repetition, film
 * grain, tone mapping, frame packing, display orientation, mastering display colour volume,
 * colour remapping, content light level, alternative transfer characteristics, ambient viewing
 * environment. Everything else (user data, registered T.35 payloads, unknown types) is removed.
 */
const SEI_KEPT: ReadonlySet<number> = new Set([
  0, 1, 2, 6, 7, 19, 23, 45, 47, 137, 142, 144, 147, 148,
]);
const RBSP_STOP = 0x80;

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** NAL payload bytes with the emulation-prevention bytes (the 03 in 00 00 03) removed. */
function unescapeRbsp(escaped: Uint8Array): Uint8Array {
  const out: number[] = [];
  let zeros = 0;
  for (const byte of escaped) {
    if (zeros >= 2 && byte === 3) {
      zeros = 0;
      continue;
    }
    zeros = byte === 0 ? zeros + 1 : 0;
    out.push(byte);
  }
  return Uint8Array.from(out);
}

/** The payload types of the SEI messages in `rbsp`, or null when it doesn't parse. */
function seiPayloadTypes(rbsp: Uint8Array): number[] | null {
  const data = view(rbsp);
  const types: number[] = [];
  let at = 0;
  const readCoded = (): number | null => {
    let value = 0;
    while (at < rbsp.length && data.getUint8(at) === 0xff) {
      value += 255;
      at += 1;
    }
    if (at >= rbsp.length) return null;
    value += data.getUint8(at);
    at += 1;
    return value;
  };
  while (at < rbsp.length) {
    if (data.getUint8(at) === RBSP_STOP && rbsp.subarray(at + 1).every((byte) => byte === 0)) {
      return types;
    }
    const type = readCoded();
    const size = readCoded();
    if (type === null || size === null || at + size > rbsp.length) return null;
    types.push(type);
    at += size;
  }
  return null;
}

/** Bytes a filler_payload message of `payload` 0xFF bytes takes, header included. */
function fillerMessageLength(payload: number): number {
  return 1 + Math.floor(payload / 255) + 1 + payload;
}

function writeFillerMessage(target: number[], payload: number): void {
  target.push(SEI_FILLER_PAYLOAD);
  for (let left = payload; ; left -= 255) {
    if (left < 255) {
      target.push(left);
      break;
    }
    target.push(0xff);
  }
  for (let i = 0; i < payload; i++) target.push(0xff);
}

/**
 * An SEI NAL body of exactly `length` bytes holding only filler_payload messages (0xFF bytes,
 * which decoders skip). 0xFF never forms 00 00, so the body needs no emulation prevention and
 * its length is exact. One message can't hit every length (the size field grows a byte at each
 * multiple of 255), so an empty second message fills those gaps.
 */
export function fillerSeiBody(length: number): Uint8Array | null {
  const room = length - 1;
  for (const extra of [0, 2]) {
    const target = room - extra;
    const lowest = Math.max(0, target - 2 - Math.floor(target / 255));
    for (let payload = lowest; payload <= target; payload++) {
      if (fillerMessageLength(payload) !== target) continue;
      const body: number[] = [];
      writeFillerMessage(body, payload);
      if (extra !== 0) writeFillerMessage(body, 0);
      body.push(RBSP_STOP);
      return Uint8Array.from(body);
    }
  }
  return null;
}

/**
 * Rewrites an H.264 SEI NAL unit (header byte first, escaped body after it) in place as filler
 * when none of its messages is one a decoder needs (`SEI_KEPT`). A NAL that mixes needed messages
 * with others can't be rewritten without re-escaping the rest, so it is unscrubbable.
 */
export function scrubAvcSeiNal(nal: Uint8Array): PacketScrub {
  if (nal.length === 0 || (view(nal).getUint8(0) & 0x1f) !== AVC_NAL_SEI) return "kept";
  const types = seiPayloadTypes(unescapeRbsp(nal.subarray(1)));
  if (types === null) return "unscrubbable";
  const removed = types.filter((type) => !SEI_KEPT.has(type));
  if (removed.length === 0) return "kept";
  if (removed.length !== types.length) return "unscrubbable";
  const body = fillerSeiBody(nal.length - 1);
  if (body === null) return "unscrubbable";
  nal.set(body, 1);
  return "scrubbed";
}

/** Walks the length-prefixed NAL units of one AVC sample. */
function scrubAvcSample(sample: Uint8Array, lengthSize: number): PacketScrub {
  const data = view(sample);
  let result: PacketScrub = "kept";
  for (let at = 0; at + lengthSize <= sample.length;) {
    let size = 0;
    for (let i = 0; i < lengthSize; i++) size = size * 256 + data.getUint8(at + i);
    at += lengthSize;
    if (at + size > sample.length) return "unscrubbable";
    const nal = scrubAvcSeiNal(sample.subarray(at, at + size));
    if (nal === "unscrubbable") return nal;
    if (nal === "scrubbed") result = nal;
    at += size;
  }
  return result;
}

const AAC_ID_DSE = 4;
const AAC_ID_PCE = 5;
const AAC_ID_FIL = 6;
/** extension_type values that carry no audio: fill, fill data, data element. */
const AAC_FILLER_EXTENSIONS: ReadonlySet<number> = new Set([0, 1, 2]);

function readBits(bytes: Uint8Array, at: number, count: number): number {
  const data = view(bytes);
  let value = 0;
  for (let i = 0; i < count; i++) {
    const bit = at + i;
    value = value * 2 + ((data.getUint8(bit >> 3) >> (7 - (bit & 7))) & 1);
  }
  return value;
}

function clearBits(bytes: Uint8Array, at: number, count: number): void {
  const data = view(bytes);
  for (let bit = at; bit < at + count; bit++) {
    const index = bit >> 3;
    data.setUint8(index, data.getUint8(index) & ~(0x80 >> (bit & 7)));
  }
}

/**
 * Zeroes the payload of the fill and data-stream elements an AAC frame (raw_data_block) opens
 * with, where encoders write their ident. A program config element there is unscrubbable (its
 * comment field sits after variable-length channel lists). Stops at the first audio element:
 * finding elements after it would take decoding the spectral data, so SBR data and anything
 * else there stays as it is.
 */
export function scrubAacFrame(frame: Uint8Array): PacketScrub {
  const bits = frame.length * 8;
  let at = 0;
  let changed = false;
  while (at + 3 <= bits) {
    const id = readBits(frame, at, 3);
    if (id === AAC_ID_FIL) {
      if (at + 7 > bits) break;
      let count = readBits(frame, at + 3, 4);
      at += 7;
      if (count === 15) {
        if (at + 8 > bits) break;
        count += readBits(frame, at, 8) - 1;
        at += 8;
      }
      const end = at + count * 8;
      if (end > bits) break;
      // An empty element or one with audio extension data (SBR, DRC) stays; keep scanning.
      if (count > 0 && AAC_FILLER_EXTENSIONS.has(readBits(frame, at, 4))) {
        clearBits(frame, at, end - at);
        changed = true;
      }
      at = end;
    } else if (id === AAC_ID_DSE) {
      if (at + 16 > bits) break;
      const aligned = readBits(frame, at + 7, 1) === 1;
      let count = readBits(frame, at + 8, 8);
      at += 16;
      if (count === 255) {
        if (at + 8 > bits) break;
        count += readBits(frame, at, 8);
        at += 8;
      }
      if (aligned) at = Math.ceil(at / 8) * 8;
      const end = at + count * 8;
      if (end > bits) break;
      clearBits(frame, at, end - at);
      changed = changed || count > 0;
      at = end;
    } else if (id === AAC_ID_PCE) {
      return "unscrubbable";
    } else {
      break;
    }
  }
  return changed ? "scrubbed" : "kept";
}

/**
 * Whether an AudioSpecificConfig lays out its channels with a program config element
 * (channelConfiguration 0), whose comment field can carry any text.
 */
export function aacConfigHasProgramConfig(config: Uint8Array): boolean {
  let at = 5;
  if (config.length < 2) return false;
  if (readBits(config, 0, 5) === 31) at += 6;
  if (readBits(config, at, 4) === 15) at += 24;
  at += 4;
  if (at + 4 > config.length * 8) return false;
  return readBits(config, at, 4) === 0;
}

// ---------------------------------------------------------------------------------------------
// MP4

type Box = {
  readonly type: string;
  readonly start: number;
  readonly body: number;
  readonly end: number;
};

function* boxes(bytes: Uint8Array, start: number, end: number): Generator<Box> {
  const data = view(bytes);
  for (let at = start; at + 8 <= end;) {
    let size = data.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    let body = at + 8;
    if (size === 1) {
      if (at + 16 > end) return;
      size = Number(data.getBigUint64(at + 8));
      body = at + 16;
    } else if (size === 0) {
      size = end - at;
    }
    if (size < body - at || at + size > end) return;
    yield { type, start: at, body, end: at + size };
    at += size;
  }
}

function child(bytes: Uint8Array, parent: Box, type: string): Box | null {
  for (const box of boxes(bytes, parent.body, parent.end)) if (box.type === type) return box;
  return null;
}

function descend(bytes: Uint8Array, parent: Box, types: readonly string[]): Box | null {
  let box: Box | null = parent;
  for (const type of types) {
    if (box === null) return null;
    box = child(bytes, box, type);
  }
  return box;
}

type SampleKind =
  | { readonly kind: "avc"; readonly lengthSize: number }
  | { readonly kind: "aac"; readonly programConfig: boolean }
  | { readonly kind: "unreadable"; readonly track: "audio" | "video" }
  | { readonly kind: "other" };

/** Bytes before a sample entry's child boxes (ISO 14496-12 VisualSampleEntry, AudioSampleEntry). */
const VISUAL_ENTRY_FIELDS = 78;
const AUDIO_ENTRY_FIELDS = 28;

/** Reads an MPEG-4 descriptor header (tag and variable-length size). */
function descriptor(
  data: DataView,
  at: number,
  end: number,
): { readonly tag: number; readonly body: number; readonly end: number } | null {
  if (at >= end) return null;
  const tag = data.getUint8(at);
  let size = 0;
  let cursor = at + 1;
  for (let i = 0; i < 4 && cursor < end; i++) {
    const byte = data.getUint8(cursor);
    cursor += 1;
    size = size * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) break;
  }
  return { tag, body: cursor, end: Math.min(end, cursor + size) };
}

/**
 * The AudioSpecificConfig of an esds box for AAC in the general-audio syntax scrubAacFrame
 * understands, or null for anything else.
 */
function generalAudioAacConfig(bytes: Uint8Array, esds: Box): Uint8Array | null {
  const data = view(bytes);
  const es = descriptor(data, esds.body + 4, esds.end);
  if (es === null || es.tag !== 0x03) return null;
  const flags = data.getUint8(es.body + 2);
  let at = es.body + 3;
  if (flags & 0x80) at += 2;
  if (flags & 0x40) at += 1 + data.getUint8(at);
  if (flags & 0x20) at += 2;
  const config = descriptor(data, at, es.end);
  if (config === null || config.tag !== 0x04 || data.getUint8(config.body) !== 0x40) return null;
  const specific = descriptor(data, config.body + 13, config.end);
  if (specific === null || specific.tag !== 0x05) return null;
  const objectType = data.getUint8(specific.body) >> 3;
  if (![1, 2, 3, 4, 5, 29].includes(objectType)) return null;
  return bytes.subarray(specific.body, specific.end);
}

function sampleKind(bytes: Uint8Array, stsd: Box): SampleKind {
  const [entry] = boxes(bytes, stsd.body + 8, stsd.end);
  if (entry === undefined) return { kind: "other" };
  if (entry.type === "avc1" || entry.type === "avc3") {
    for (const box of boxes(bytes, entry.body + VISUAL_ENTRY_FIELDS, entry.end)) {
      if (box.type !== "avcC") continue;
      return { kind: "avc", lengthSize: (view(bytes).getUint8(box.body + 4) & 3) + 1 };
    }
    return { kind: "unreadable", track: "video" };
  }
  if (entry.type === "mp4a") {
    for (const box of boxes(bytes, entry.body + AUDIO_ENTRY_FIELDS, entry.end)) {
      if (box.type !== "esds") continue;
      const config = generalAudioAacConfig(bytes, box);
      if (config === null) break;
      return { kind: "aac", programConfig: aacConfigHasProgramConfig(config) };
    }
    return { kind: "unreadable", track: "audio" };
  }
  return { kind: "other" };
}

/** Byte ranges of every sample in a track, from its sample size, chunk and offset tables. */
function sampleRanges(bytes: Uint8Array, stbl: Box): Array<readonly [number, number]> | null {
  const data = view(bytes);
  const stsz = child(bytes, stbl, "stsz");
  const stsc = child(bytes, stbl, "stsc");
  const stco = child(bytes, stbl, "stco") ?? child(bytes, stbl, "co64");
  if (stsz === null || stsc === null || stco === null) return null;
  const fixedSize = data.getUint32(stsz.body + 4);
  const sampleCount = data.getUint32(stsz.body + 8);
  const sizeOf = (i: number) =>
    fixedSize !== 0 ? fixedSize : data.getUint32(stsz.body + 12 + i * 4);
  const chunkCount = data.getUint32(stco.body + 4);
  const wide = stco.type === "co64";
  const chunkOffset = (i: number) =>
    wide ? Number(data.getBigUint64(stco.body + 8 + i * 8)) : data.getUint32(stco.body + 8 + i * 4);
  const runs = data.getUint32(stsc.body + 4);
  const ranges: Array<readonly [number, number]> = [];
  let sample = 0;
  for (let run = 0; run < runs; run++) {
    const entry = stsc.body + 8 + run * 12;
    const firstChunk = data.getUint32(entry) - 1;
    const perChunk = data.getUint32(entry + 4);
    const lastChunk = run + 1 < runs ? data.getUint32(entry + 12) - 1 : chunkCount;
    for (let chunk = firstChunk; chunk < lastChunk; chunk++) {
      let offset = chunkOffset(chunk);
      for (let i = 0; i < perChunk && sample < sampleCount; i++, sample++) {
        const size = sizeOf(sample);
        if (offset + size > bytes.length) return null;
        ranges.push([offset, offset + size]);
        offset += size;
      }
    }
  }
  return sample === sampleCount ? ranges : null;
}

/**
 * Scrubs encoder and vendor data out of every H.264 and AAC sample of an MP4 file, in place.
 * Other codecs are left alone; an H.264 or AAC track whose configuration it can't read counts as
 * one it can't clean. Reports the first track it can't clean.
 */
export function scrubMp4EncodedMetadata(bytes: Uint8Array): EncodedMetadataScrub {
  const root: Box = { type: "", start: 0, body: 0, end: bytes.length };
  const moov = child(bytes, root, "moov");
  if (moov === null) return { kind: "unscrubbable", track: "video", reason: "no moov box" };
  let scrubbed = 0;
  for (const trak of boxes(bytes, moov.body, moov.end)) {
    if (trak.type !== "trak") continue;
    const stbl = descend(bytes, trak, ["mdia", "minf", "stbl"]);
    const stsd = stbl === null ? null : child(bytes, stbl, "stsd");
    if (stbl === null || stsd === null) {
      return { kind: "unscrubbable", track: "video", reason: "a track without a sample table" };
    }
    const kind = sampleKind(bytes, stsd);
    if (kind.kind === "other") continue;
    if (kind.kind === "unreadable") {
      return {
        kind: "unscrubbable",
        track: kind.track,
        reason: "a codec configuration it can't read",
      };
    }
    const track = kind.kind === "aac" ? "audio" : "video";
    if (kind.kind === "aac" && kind.programConfig) {
      return { kind: "unscrubbable", track, reason: "an AAC program config element" };
    }
    const ranges = sampleRanges(bytes, stbl);
    if (ranges === null)
      return { kind: "unscrubbable", track, reason: "an unreadable sample table" };
    for (const [start, end] of ranges) {
      const sample = bytes.subarray(start, end);
      const result =
        kind.kind === "aac" ? scrubAacFrame(sample) : scrubAvcSample(sample, kind.lengthSize);
      if (result === "unscrubbable") {
        return {
          kind: "unscrubbable",
          track,
          reason:
            kind.kind === "aac"
              ? "an AAC program config element"
              : "an H.264 SEI unit that mixes needed and other messages",
        };
      }
      if (result === "scrubbed") scrubbed += 1;
    }
  }
  return { kind: "clean", scrubbed };
}
