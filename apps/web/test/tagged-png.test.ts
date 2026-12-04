import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { taggedPng } from "../src/lib/tagged-png";

type Chunk = { readonly type: string; readonly data: Uint8Array };

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 255]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function chunks(blob: Blob): Promise<Chunk[]> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  expect(Array.from(bytes.subarray(0, 8))).toEqual([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);
  const out: Chunk[] = [];
  for (let at = 8; at < bytes.length;) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    expect({ type, crc: view.getUint32(at + 8 + length) }).toEqual({
      type,
      crc: crc(bytes.subarray(at + 4, at + 8 + length)),
    });
    out.push({ type, data: bytes.subarray(at + 8, at + 8 + length) });
    at += 12 + length;
  }
  return out;
}

function pixels(width: number, height: number) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i++) data[i] = (i * 37 + 11) & 255;
  return { width, height, data };
}

describe("taggedPng", () => {
  it("stores the pixels exactly, behind a cICP chunk", async () => {
    const image = pixels(7, 5);
    const parts = await chunks(
      await taggedPng(image, { kind: "cicp", primaries: 12, transfer: 13 }),
    );
    expect(parts.map((part) => part.type)).toEqual(["IHDR", "cICP", "IDAT", "IEND"]);
    expect(Array.from(parts[1]!.data)).toEqual([12, 13, 0, 1]);
    const raw = inflateSync(parts[2]!.data);
    const row = image.width * 4;
    for (let y = 0; y < image.height; y++) {
      expect(raw[y * (row + 1)]).toBe(0);
      expect(Array.from(raw.subarray(y * (row + 1) + 1, (y + 1) * (row + 1)))).toEqual(
        Array.from(image.data.subarray(y * row, (y + 1) * row)),
      );
    }
  });

  it("carries the ICC profile compressed in iCCP", async () => {
    const profile = new Uint8Array(300).map((_, i) => i & 255);
    const parts = await chunks(await taggedPng(pixels(2, 2), { kind: "icc", profile }));
    const iccp = parts.find((part) => part.type === "iCCP");
    expect(iccp).toBeDefined();
    const nameEnd = iccp!.data.indexOf(0);
    expect(String.fromCharCode(...iccp!.data.subarray(0, nameEnd))).toBe("ICC profile");
    expect(iccp!.data[nameEnd + 1]).toBe(0);
    expect(Array.from(inflateSync(iccp!.data.subarray(nameEnd + 2)))).toEqual(Array.from(profile));
  });

  it("splits pixel data across stored blocks and IDAT chunks without losing a byte", async () => {
    const image = pixels(300, 300);
    const parts = await chunks(
      await taggedPng(image, { kind: "cicp", primaries: 9, transfer: 13 }),
    );
    const idat = parts.filter((part) => part.type === "IDAT");
    const zlib = new Uint8Array(idat.reduce((n, part) => n + part.data.length, 0));
    let at = 0;
    for (const part of idat) {
      zlib.set(part.data, at);
      at += part.data.length;
    }
    expect(inflateSync(zlib).length).toBe(300 * (300 * 4 + 1));
  });
});
