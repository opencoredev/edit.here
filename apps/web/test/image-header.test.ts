import { describe, expect, it } from "vitest";
import { parseImageHeader, readImageHeader, withoutOrientation } from "../src/lib/image-header";

const u16 = (n: number) => [(n >> 8) & 255, n & 255];
const u32 = (n: number) => [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];

/** A big-endian TIFF block whose IFD0 holds only the Orientation tag. */
function tiff(orientation: number): number[] {
  return [
    0x4d,
    0x4d,
    0,
    42,
    ...u32(8),
    ...u16(1),
    ...u16(0x0112),
    ...u16(3),
    ...u32(1),
    ...u16(orientation),
    0,
    0,
    ...u32(0),
  ];
}

function segment(marker: number, body: number[]): number[] {
  return [0xff, marker, ...u16(body.length + 2), ...body];
}

function jpeg(
  width: number,
  height: number,
  orientation: number | null,
  extra: number[] = [],
): Uint8Array<ArrayBuffer> {
  const exif =
    orientation === null
      ? []
      : segment(0xe1, [...Array.from("Exif\0\0", (c) => c.charCodeAt(0)), ...tiff(orientation)]);
  const sof = segment(0xc0, [
    8,
    ...u16(height),
    ...u16(width),
    3,
    1,
    0x22,
    0,
    2,
    0x11,
    1,
    3,
    0x11,
    1,
  ]);
  return new Uint8Array([
    0xff,
    0xd8,
    ...segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0]),
    ...exif,
    ...extra,
    ...sof,
    0xff,
    0xda,
  ]);
}

function pngExif(orientation: number): number[] {
  const body = tiff(orientation);
  return [...u32(body.length), ...Array.from("eXIf", (c) => c.charCodeAt(0)), ...body, 0, 0, 0, 0];
}

function png(width: number, height: number, chunks: number[][] = []): Uint8Array<ArrayBuffer> {
  const chunk = (type: string, data: number[]) => [
    ...u32(data.length),
    ...Array.from(type, (c) => c.charCodeAt(0)),
    ...data,
    0,
    0,
    0,
    0,
  ];
  return new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunk("IHDR", [...u32(width), ...u32(height), 8, 6, 0, 0, 0]),
    ...chunks.flat(),
    ...chunk("IDAT", [1, 2, 3]),
  ]);
}

describe("parseImageHeader", () => {
  it("reads a JPEG's stored size and EXIF orientation", () => {
    expect(parseImageHeader(jpeg(8064, 6048, 6), true)).toEqual({
      stored: { width: 8064, height: 6048 },
      orientation: 6,
      orientationField: { offset: 39, littleEndian: false },
    });
    expect(parseImageHeader(jpeg(4000, 3000, null), true)).toEqual({
      stored: { width: 4000, height: 3000 },
      orientation: 1,
      orientationField: null,
    });
  });

  it("skips other segments before the frame and keeps the first EXIF block's orientation", () => {
    const later = segment(0xe1, [...Array.from("Exif\0\0", (c) => c.charCodeAt(0)), ...tiff(3)]);
    const icc = segment(
      0xe2,
      Array.from({ length: 300 }, () => 7),
    );
    expect(parseImageHeader(jpeg(10, 20, 8, [...icc, ...later]), true)).toEqual({
      stored: { width: 10, height: 20 },
      orientation: 8,
      orientationField: { offset: 39, littleEndian: false },
    });
  });

  it("reads an EXIF block that comes after the frame, as browsers do", () => {
    const exif = segment(0xe1, [...Array.from("Exif\0\0", (c) => c.charCodeAt(0)), ...tiff(6)]);
    const bytes = jpeg(24, 16, null);
    const turned = new Uint8Array([...bytes.subarray(0, -2), ...exif, 0xff, 0xda]);
    expect(parseImageHeader(turned, true)).toMatchObject({
      stored: { width: 24, height: 16 },
      orientation: 6,
    });
    expect(parseImageHeader(turned.subarray(0, -2), false)).toBe("more");
  });

  it("asks for more bytes when the frame is past the end, and gives up on a whole file", () => {
    const bytes = jpeg(10, 20, 6).subarray(0, 30);
    expect(parseImageHeader(bytes, false)).toBe("more");
    expect(parseImageHeader(bytes, true)).toBeNull();
  });

  it("reads a PNG's size, and refuses one an eXIf chunk turns", () => {
    expect(parseImageHeader(png(1290, 26000), true)).toEqual({
      stored: { width: 1290, height: 26000 },
      orientation: 1,
      orientationField: null,
    });
    expect(parseImageHeader(png(5, 6, [pngExif(1)]), true)).toEqual({
      stored: { width: 5, height: 6 },
      orientation: 1,
      orientationField: null,
    });
    expect(parseImageHeader(png(5, 6, [pngExif(6)]), true)).toBeNull();
  });

  it("reads nothing from other formats", () => {
    expect(parseImageHeader(new TextEncoder().encode("RIFF....WEBPVP8 "), true)).toBeNull();
  });
});

describe("readImageHeader", () => {
  it("reads from a Blob", async () => {
    await expect(readImageHeader(new Blob([jpeg(300, 200, 5)]))).resolves.toEqual({
      stored: { width: 300, height: 200 },
      orientation: 5,
      orientationField: { offset: 39, littleEndian: false },
    });
  });

  it("copies a file with its orientation set to none", async () => {
    const bytes = jpeg(300, 200, 6);
    const header = await readImageHeader(new Blob([bytes]));
    if (header === null) throw new Error("no header");
    const upright = new Uint8Array(
      await withoutOrientation(new Blob([bytes]), header).arrayBuffer(),
    );
    expect(parseImageHeader(upright, true)).toEqual({
      stored: { width: 300, height: 200 },
      orientation: 1,
      orientationField: null,
    });
    expect([...upright.subarray(0, 39)]).toEqual([...bytes.subarray(0, 39)]);
    expect([...upright.subarray(41)]).toEqual([...bytes.subarray(41)]);
  });
});
