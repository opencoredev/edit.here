import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  cmykToDisplayP3,
  isCmykProfile,
  jpegOrientation,
  readColorDeclaration,
  workingColorSpace,
} from "../src/index";

const fixtures = fileURLToPath(
  new URL("../../../apps/web/bench/fixtures/true-color/", import.meta.url),
);

const ascii = (text: string) => Array.from(text, (c) => c.charCodeAt(0));
const u16 = (n: number) => [(n >> 8) & 255, n & 255];
const u32 = (n: number) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];

type Patch = { readonly source: readonly number[]; readonly p3: readonly number[] };
type Fixture = { readonly file: string; readonly patches: readonly Patch[] };

function manifestPatches(file: string): readonly Patch[] {
  const manifest = JSON.parse(readFileSync(`${fixtures}manifest.json`, "utf8")) as {
    readonly fixtures: readonly Fixture[];
  };
  const fixture = manifest.fixtures.find((candidate) => candidate.file === file);
  if (fixture === undefined) throw new Error(`no ${file} in the manifest`);
  return fixture.patches;
}

function convertInks(profile: Uint8Array, inks: readonly (readonly number[])[]): number[][] {
  const convert = cmykToDisplayP3(profile);
  if (convert === null) throw new Error("no converter");
  const rgba = new Uint8ClampedArray(inks.length * 4);
  convert(new Uint8Array(inks.flat()), rgba);
  return inks.map((_, i) => Array.from(rgba.subarray(i * 4, i * 4 + 4)));
}

/** A CMYK profile with one `mft2` table whose Lab output is `lab` at each corner of a 2-point grid. */
function mft2Profile(
  lab: (c: number, m: number, y: number, k: number) => readonly number[],
): Uint8Array {
  const entries = 2;
  const ramp = [...u16(0), ...u16(65_535)];
  const clut: number[] = [];
  for (const c of [0, 1]) {
    for (const m of [0, 1]) {
      for (const y of [0, 1]) {
        for (const k of [0, 1]) {
          const [l, a, b] = lab(c, m, y, k);
          // Legacy (v2) 16-bit Lab: L* 100 is 0xff00, a* and b* 0 are 0x8000.
          clut.push(
            ...u16(Math.round(l! * 652.8)),
            ...u16(Math.round((a! + 128) * 256)),
            ...u16(Math.round((b! + 128) * 256)),
          );
        }
      }
    }
  }
  const identity = [65_536, 0, 0, 0, 65_536, 0, 0, 0, 65_536].flatMap(u32);
  const tag = [
    ...ascii("mft2"),
    0,
    0,
    0,
    0,
    4,
    3,
    2,
    0,
    ...identity,
    ...u16(entries),
    ...u16(entries),
    ...Array.from({ length: 4 }, () => ramp).flat(),
    ...clut,
    ...Array.from({ length: 3 }, () => ramp).flat(),
  ];
  const tagAt = 128 + 4 + 12;
  const header = Array.from({ length: 128 }, () => 0);
  header.splice(0, 4, ...u32(tagAt + tag.length));
  header.splice(12, 4, ...ascii("prtr"));
  header.splice(16, 4, ...ascii("CMYK"));
  header.splice(20, 4, ...ascii("Lab "));
  return new Uint8Array([
    ...header,
    ...u32(1),
    ...ascii("A2B0"),
    ...u32(tagAt),
    ...u32(tag.length),
    ...tag,
  ]);
}

const exif = (littleEndian: boolean, orientation: number) => {
  const w16 = (n: number) => (littleEndian ? u16(n).toReversed() : u16(n));
  const w32 = (n: number) => (littleEndian ? u32(n).toReversed() : u32(n));
  const tiff = [
    ...ascii(littleEndian ? "II" : "MM"),
    ...w16(42),
    ...w32(8),
    ...w16(1),
    ...w16(0x0112),
    ...w16(3),
    ...w32(1),
    ...w16(orientation),
    0,
    0,
    ...w32(0),
  ];
  const body = [...ascii("Exif"), 0, 0, ...tiff];
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe1,
    ...u16(body.length + 2),
    ...body,
    0xff,
    0xda,
    0,
    2,
  ]);
};

const png = (...chunks: (readonly [string, readonly number[]])[]) =>
  new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    ...chunks.flatMap(([type, body]) => [...u32(body.length), ...ascii(type), ...body, 0, 0, 0, 0]),
  ]);

const segment = (index: number, bytes: readonly number[]) => [
  0xff,
  0xe2,
  ...u16(2 + 14 + bytes.length),
  ...ascii("ICC_PROFILE\0"),
  index,
  2,
  ...bytes,
];

const lutProfile = (id: string) => {
  const profile = new Uint8Array(132);
  profile.set(ascii("RGB "), 16);
  profile.set(ascii("Lab "), 20);
  profile.set(
    id.match(/../g)!.map((byte) => Number.parseInt(byte, 16)),
    84,
  );
  return { kind: "icc", profile } as const;
};

describe("CMYK to Display P3", () => {
  it("matches LittleCMS on every patch of the press profile fixture", () => {
    const profile = new Uint8Array(readFileSync(`${fixtures}cmyk.jpg.icc`));
    const patches = manifestPatches("cmyk.jpg");
    const got = convertInks(
      profile,
      patches.map((patch) => patch.source.map((v) => Math.round(v * 255))),
    );
    patches.forEach((patch, i) => {
      const want = patch.p3.map((v) => Math.round(v * 255));
      for (let c = 0; c < 3; c++) expect(Math.abs(got[i]![c]! - want[c]!)).toBeLessThanOrEqual(1);
      expect(got[i]![3]).toBe(255);
    });
  });

  it("reads a v2 lut16 table with legacy Lab encoding", () => {
    // Black ink alone darkens; the other inks don't matter for this check.
    const profile = mft2Profile((_c, _m, _y, k) => [k === 1 ? 0 : 100, 0, 0]);
    const [white, black, half] = convertInks(profile, [
      [0, 0, 0, 0],
      [0, 0, 0, 255],
      [255, 255, 255, 0],
    ]);
    expect(white).toEqual([255, 255, 255, 255]);
    expect(black).toEqual([0, 0, 0, 255]);
    expect(half).toEqual([255, 255, 255, 255]);
  });

  it("keeps black ink apart from the other inks", () => {
    // Chrome folds K into C, M and Y; here cyan alone stays light and K alone stays neutral.
    const profile = mft2Profile((c, _m, _y, k) => [100 - 60 * k - 20 * c, -30 * c, -20 * c]);
    const [cyan, black] = convertInks(profile, [
      [255, 0, 0, 0],
      [0, 0, 0, 255],
    ]);
    expect(cyan![0]).toBeLessThan(cyan![2]!);
    expect(new Set(black!.slice(0, 3)).size).toBe(1);
  });

  it("refuses profiles it can't convert with", () => {
    const rgb = new Uint8Array(readFileSync(`${fixtures}p3.jpg.icc`));
    expect(isCmykProfile(rgb)).toBe(false);
    expect(cmykToDisplayP3(rgb)).toBeNull();
    const truncated = mft2Profile(() => [100, 0, 0]).subarray(0, 200);
    expect(isCmykProfile(truncated)).toBe(true);
    expect(cmykToDisplayP3(truncated)).toBeNull();
    expect(cmykToDisplayP3(new Uint8Array(10))).toBeNull();
  });
});

describe("JPEG EXIF orientation", () => {
  it("reads the orientation in either byte order", () => {
    expect(jpegOrientation(exif(false, 6))).toBe(6);
    expect(jpegOrientation(exif(true, 8))).toBe(8);
  });

  it("falls back to upright for missing or invalid values", () => {
    expect(jpegOrientation(exif(false, 9))).toBe(1);
    expect(jpegOrientation(new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0, 2]))).toBe(1);
    expect(jpegOrientation(new Uint8Array([0x89, 0x50]))).toBe(1);
  });
});

describe("color declarations", () => {
  it("prefers cICP over the sRGB chunk and keeps its transfer", () => {
    const declaration = readColorDeclaration(png(["sRGB", [0]], ["cICP", [12, 13, 0, 1]]));
    expect(declaration).toEqual({ kind: "cicp", primaries: 12, transfer: 13 });
    if (declaration.kind !== "cicp") throw new Error("not cICP");
    expect(workingColorSpace(declaration)).toBe("display-p3");
  });

  it("joins a JPEG's ICC segments in sequence order", () => {
    const jpeg = new Uint8Array([
      0xff,
      0xd8,
      ...segment(2, [3, 4]),
      ...segment(1, [1, 2]),
      0xff,
      0xda,
    ]);
    const declaration = readColorDeclaration(jpeg);
    expect(declaration).toEqual({ kind: "icc", profile: new Uint8Array([1, 2, 3, 4]) });
  });

  it("keeps sRGB profiles in sRGB and wider RGB profiles in Display P3", () => {
    for (const [file, space] of [
      ["srgb-icc.jpg.icc", "srgb"],
      ["p3.jpg.icc", "display-p3"],
      ["adobergb.jpg.icc", "display-p3"],
      ["prophoto.jpg.icc", "display-p3"],
    ] as const) {
      const profile = new Uint8Array(readFileSync(`${fixtures}${file}`));
      expect({ file, space: workingColorSpace({ kind: "icc", profile }) }).toEqual({ file, space });
    }
  });

  it("keeps the registry's lookup-table sRGB v4 profiles in sRGB and other ones in Display P3", () => {
    expect(workingColorSpace(lutProfile("34562abf994ccd066d2c5721d0d68c5d"))).toBe("srgb");
    expect(workingColorSpace(lutProfile("fc66337837e2886bfd72e9838228f1b8"))).toBe("srgb");
    expect(workingColorSpace(lutProfile("00112233445566778899aabbccddeeff"))).toBe("display-p3");
  });
});
