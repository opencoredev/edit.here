import { describe, expect, it } from "vitest";
import { withoutColorProfile } from "../src/editors/image/color-profile";

const ascii = (text: string) => Array.from(text, (c) => c.charCodeAt(0));
const u32le = (n: number) => [n & 255, (n >> 8) & 255, (n >> 16) & 255, n >>> 24];

function riffChunk(type: string, body: readonly number[]): number[] {
  return [...ascii(type), ...u32le(body.length), ...body, ...(body.length % 2 === 1 ? [0] : [])];
}

function webp(...chunks: number[][]): Blob {
  const body = [...ascii("WEBP"), ...chunks.flat()];
  return new Blob([new Uint8Array([...ascii("RIFF"), ...u32le(body.length), ...body])], {
    type: "image/webp",
  });
}

const vp8x = (flags: number) => riffChunk("VP8X", [flags, 0, 0, 0, 9, 0, 0, 9, 0, 0]);
const iccp = riffChunk("ICCP", [1, 2, 3, 4, 5]);
const alph = riffChunk("ALPH", [7, 7, 7]);
const vp8 = riffChunk("VP8 ", [9, 8, 7, 6]);

const bytesOf = async (blob: Blob) => Array.from(new Uint8Array(await blob.arrayBuffer()));

describe("withoutColorProfile", () => {
  it("drops a JPEG's ICC profile segment and keeps everything else", async () => {
    const soi = [0xff, 0xd8];
    const jfif = [0xff, 0xe0, 0, 7, ...ascii("JFIF\0")];
    const icc = [0xff, 0xe2, 0, 18, ...ascii("ICC_PROFILE\0"), 1, 1, 0xaa, 0xbb];
    const dqt = [0xff, 0xdb, 0, 4, 1, 2];
    const scan = [0xff, 0xda, 0, 3, 0, 0x12, 0x34, 0xff, 0xd9];
    const jpeg = new Blob([new Uint8Array([...soi, ...jfif, ...icc, ...dqt, ...scan])], {
      type: "image/jpeg",
    });
    const out = await withoutColorProfile(jpeg);
    expect(out.type).toBe("image/jpeg");
    expect(await bytesOf(out)).toEqual([...soi, ...jfif, ...dqt, ...scan]);
  });

  it("finds a JPEG's ICC profile after 0xFF fill bytes", async () => {
    const soi = [0xff, 0xd8];
    const icc = [0xff, 0xe2, 0, 16, ...ascii("ICC_PROFILE\0"), 1, 1];
    const scan = [0xff, 0xda, 0, 3, 0, 0x12, 0x34, 0xff, 0xd9];
    const jpeg = new Blob([new Uint8Array([...soi, 0xff, 0xff, ...icc, ...scan])], {
      type: "image/jpeg",
    });
    expect(await bytesOf(await withoutColorProfile(jpeg))).toEqual([...soi, ...scan]);
  });

  it("leaves a WebP whose chunks don't fill its RIFF size exactly unchanged", async () => {
    const tagged = await bytesOf(webp(vp8x(0x20), iccp, vp8));
    const trailing = [...ascii("EXIF"), ...u32le(100)];
    const withTrailer = new Blob([new Uint8Array([...tagged, ...trailing])], {
      type: "image/webp",
    });
    expect(await withoutColorProfile(withTrailer)).toBe(withTrailer);
    const overrun = tagged.slice();
    overrun.splice(4, 4, ...u32le(tagged.length - 8 + trailing.length));
    const truncated = new Blob([new Uint8Array([...overrun, ...trailing])], { type: "image/webp" });
    expect(await withoutColorProfile(truncated)).toBe(truncated);
  });

  it("leaves a JPEG without a start marker and a WebP with a short VP8X unchanged", async () => {
    const icc = [0xff, 0xe2, 0, 16, ...ascii("ICC_PROFILE\0"), 1, 1];
    const noSoi = new Blob([new Uint8Array([0xff, 0xd9, ...icc, 0xff, 0xda, 0, 2])], {
      type: "image/jpeg",
    });
    expect(await withoutColorProfile(noSoi)).toBe(noSoi);
    const shortHeader = webp(riffChunk("VP8X", []), iccp, vp8);
    expect(await withoutColorProfile(shortHeader)).toBe(shortHeader);
  });

  it("turns an opaque WebP into the simple format once its profile is gone", async () => {
    const out = await withoutColorProfile(webp(vp8x(0x20), iccp, vp8));
    expect(await bytesOf(out)).toEqual(await bytesOf(webp(vp8)));
  });

  it("keeps the extended header a WebP with alpha needs, with the profile flag cleared", async () => {
    const out = await withoutColorProfile(webp(vp8x(0x30), iccp, alph, vp8));
    expect(await bytesOf(out)).toEqual(await bytesOf(webp(vp8x(0x10), alph, vp8)));
  });

  it("returns files without a profile, and PNGs, unchanged", async () => {
    const plain = webp(vp8);
    expect(await withoutColorProfile(plain)).toBe(plain);
    const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" });
    expect(await withoutColorProfile(png)).toBe(png);
  });
});
