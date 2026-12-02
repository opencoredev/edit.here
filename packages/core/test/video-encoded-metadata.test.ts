import {
  aacConfigHasProgramConfig,
  fillerSeiBody,
  scrubAacFrame,
  scrubAvcSeiNal,
  scrubMp4EncodedMetadata,
} from "@edit-here/core";
import { describe, expect, it } from "vitest";

const ascii = (value: string) => Array.from(value, (char) => char.charCodeAt(0));
const UUID = Array.from({ length: 16 }, (_, i) => i + 1);

/** An H.264 SEI NAL: header, the messages as given, stop bit, with emulation prevention. */
function seiNal(messages: readonly (readonly [number, readonly number[]])[]): Uint8Array {
  const body: number[] = [];
  for (const [type, payload] of messages) {
    body.push(type);
    let size = payload.length;
    while (size >= 255) {
      body.push(0xff);
      size -= 255;
    }
    body.push(size, ...payload);
  }
  body.push(0x80);
  const escaped: number[] = [];
  for (const byte of body) {
    if (escaped.length >= 2 && escaped.at(-1) === 0 && escaped.at(-2) === 0 && byte <= 3) {
      escaped.push(3);
    }
    escaped.push(byte);
  }
  return Uint8Array.from([0x06, ...escaped]);
}

const zeros = (length: number) => Array.from({ length }, () => 0);
const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const box = (type: string, payload: readonly number[]) => [
  ...u32(8 + payload.length),
  ...ascii(type),
  ...payload,
];
const descriptor = (tag: number, body: readonly number[]) => [tag, body.length, ...body];

/** An MP4 movie box with one track whose sample description holds `entry`, and no sample tables. */
function mp4WithSampleEntry(entry: readonly number[]): Uint8Array {
  const stsd = box("stsd", [...zeros(4), ...u32(1), ...entry]);
  return Uint8Array.from(box("moov", box("trak", box("mdia", box("minf", box("stbl", stsd))))));
}

/** An mp4a sample entry whose esds carries this AudioSpecificConfig. */
function mp4aEntry(audioSpecificConfig: readonly number[]): number[] {
  const decoderConfig = descriptor(0x04, [
    0x40,
    0x15,
    ...zeros(11),
    ...descriptor(0x05, audioSpecificConfig),
  ]);
  const esds = box("esds", [...zeros(4), ...descriptor(0x03, [0, 1, 0, ...decoderConfig])]);
  return box("mp4a", [...zeros(28), ...esds]);
}

function text(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes);
}

describe("fillerSeiBody", () => {
  it("fills every length exactly with filler messages and no 00 00 run", () => {
    for (let length = 3; length < 800; length++) {
      const body = fillerSeiBody(length);
      expect(body?.length, `length ${length}`).toBe(length);
      if (body === null) continue;
      expect(body[0]).toBe(3);
      expect(body.at(-1)).toBe(0x80);
      for (let i = 1; i < body.length; i++) expect(body[i - 1] === 0 && body[i] === 0).toBe(false);
    }
  });
});

describe("scrubAvcSeiNal", () => {
  it("replaces user data, x264's settings string included, keeping the NAL's length", () => {
    const secret = ascii("x264 - core 165 - options: GPS +12.3456-078.9012");
    const nal = seiNal([
      [5, [...UUID, ...secret]],
      [5, [...UUID, ...ascii("LEAKCANARY-sei")]],
    ]);
    const length = nal.length;
    expect(scrubAvcSeiNal(nal)).toBe("scrubbed");
    expect(nal.length).toBe(length);
    expect(nal[0]).toBe(0x06);
    expect(text(nal)).not.toContain("x264");
    expect(text(nal)).not.toContain("LEAKCANARY");
    expect(nal.at(-1)).toBe(0x80);
  });

  it("reads through emulation-prevention bytes", () => {
    const nal = seiNal([[5, [...UUID, 0, 0, 1, ...ascii("secret")]]]);
    expect(Array.from(nal)).toEqual(expect.arrayContaining([0, 0, 3, 1]));
    expect(scrubAvcSeiNal(nal)).toBe("scrubbed");
    expect(text(nal)).not.toContain("secret");
  });

  it("keeps SEI without user data and other NAL units as they are", () => {
    const timing = seiNal([[6, [0x84]]]);
    const before = Uint8Array.from(timing);
    expect(scrubAvcSeiNal(timing)).toBe("kept");
    expect(timing).toEqual(before);
    const slice = Uint8Array.from([0x65, ...ascii("x264")]);
    expect(scrubAvcSeiNal(slice)).toBe("kept");
    expect(text(slice)).toContain("x264");
  });

  it("replaces registered T.35 user data and unknown payload types too", () => {
    const registered = seiNal([[4, [0xb5, 0x00, 0x31, ...ascii("GA94 secret captions")]]]);
    expect(scrubAvcSeiNal(registered)).toBe("scrubbed");
    expect(text(registered)).not.toContain("secret");
    const unknown = seiNal([[200, ascii("vendor blob")]]);
    expect(scrubAvcSeiNal(unknown)).toBe("scrubbed");
    expect(text(unknown)).not.toContain("vendor");
  });

  it("keeps tone mapping and colour remapping byte for byte", () => {
    for (const type of [23, 142]) {
      const nal = seiNal([[type, [0x12, 0x34, 0x56, 0x78]]]);
      const before = Uint8Array.from(nal);
      expect(scrubAvcSeiNal(nal)).toBe("kept");
      expect(nal).toEqual(before);
    }
  });

  it("refuses a NAL that mixes user data with messages a decoder needs", () => {
    const mixed = seiNal([
      [6, [0x84]],
      [5, [...UUID, ...ascii("secret")]],
    ]);
    expect(scrubAvcSeiNal(mixed)).toBe("unscrubbable");
  });
});

describe("scrubAacFrame", () => {
  it("zeroes ffmpeg's leading fill element and leaves the audio after it", () => {
    // ffmpeg's first AAC frame: FIL with extension_type 0 and "Lavc62.11.100", then an SCE.
    const frame = Uint8Array.from([
      0xde,
      0x02,
      0x00,
      ...ascii("Lavc62.11.100"),
      0x00,
      0x02,
      0x68,
      0xaa,
      0x59,
    ]);
    expect(scrubAacFrame(frame)).toBe("scrubbed");
    expect(text(frame)).not.toContain("Lavc");
    expect(Array.from(frame.subarray(0, 2))).toEqual([0xde, 0x02]);
    expect(Array.from(frame.subarray(-3))).toEqual([0x68, 0xaa, 0x59]);
  });

  it("zeroes a leading data-stream element", () => {
    // DSE: id 4, tag 0, byte-aligned, 6 data bytes; then END.
    const frame = Uint8Array.from([0b1000_0001, 6, ...ascii("secret"), 0xe0]);
    expect(scrubAacFrame(frame)).toBe("scrubbed");
    expect(text(frame)).not.toContain("secret");
    expect(Array.from(frame.subarray(0, 2))).toEqual([0b1000_0001, 6]);
    expect(frame.at(-1)).toBe(0xe0);
  });

  it("looks past an empty fill element and refuses the program config element after it", () => {
    // FIL with count 0 (7 bits), then PCE (ID 5) starting at bit 7.
    expect(scrubAacFrame(Uint8Array.from([0b1100_0001, 0b0100_0000, ...ascii("Lavc")]))).toBe(
      "unscrubbable",
    );
  });

  it("refuses a frame that opens with a program config element", () => {
    expect(scrubAacFrame(Uint8Array.from([0b1010_0000, 0x00, ...ascii("Lavc")]))).toBe(
      "unscrubbable",
    );
  });

  it("leaves frames that open with audio untouched", () => {
    const frame = Uint8Array.from([0x00, 0x02, 0x68, ...ascii("Lavc")]);
    expect(scrubAacFrame(frame)).toBe("kept");
    expect(text(frame)).toContain("Lavc");
  });
});

describe("aacConfigHasProgramConfig", () => {
  it("spots channelConfiguration 0, the layout that brings a program config element", () => {
    // AAC-LC, 48 kHz: mono (1) and stereo (2) configs, then 0 with a PCE after it.
    expect(aacConfigHasProgramConfig(Uint8Array.from([0x11, 0x88]))).toBe(false);
    expect(aacConfigHasProgramConfig(Uint8Array.from([0x11, 0x90]))).toBe(false);
    expect(aacConfigHasProgramConfig(Uint8Array.from([0x11, 0x80, 0x04, ...ascii("Lavc")]))).toBe(
      true,
    );
  });
});

describe("scrubMp4EncodedMetadata", () => {
  it("refuses bytes that aren't an MP4 with a movie box", () => {
    expect(scrubMp4EncodedMetadata(Uint8Array.from(ascii("not an mp4 file")))).toEqual({
      kind: "unscrubbable",
      track: "video",
      reason: "no moov box",
    });
  });

  it("reads an AAC-LC track's config and goes on to its samples", () => {
    expect(scrubMp4EncodedMetadata(mp4WithSampleEntry(mp4aEntry([0x11, 0x90])))).toEqual({
      kind: "unscrubbable",
      track: "audio",
      reason: "an unreadable sample table",
    });
  });

  it("refuses AAC whose object type it can't parse, such as xHE-AAC", () => {
    // audioObjectType 31 (escape) + 10 = 42, USAC.
    expect(scrubMp4EncodedMetadata(mp4WithSampleEntry(mp4aEntry([0xf9, 0x40])))).toEqual({
      kind: "unscrubbable",
      track: "audio",
      reason: "a codec configuration it can't read",
    });
  });

  it("refuses mp4a without an esds and H.264 without an avcC", () => {
    expect(scrubMp4EncodedMetadata(mp4WithSampleEntry(box("mp4a", zeros(28))))).toEqual({
      kind: "unscrubbable",
      track: "audio",
      reason: "a codec configuration it can't read",
    });
    expect(scrubMp4EncodedMetadata(mp4WithSampleEntry(box("avc1", zeros(78))))).toEqual({
      kind: "unscrubbable",
      track: "video",
      reason: "a codec configuration it can't read",
    });
  });
});
