import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit } from "effect";
import {
  detectMediaKind,
  detectMediaKindSync,
  FILE_INPUT_ACCEPT,
  isHeifContainer,
  UnsupportedFileError,
} from "../src/index";

const file = (name: string, type = "") => ({ name, type, size: 1 });

describe("detectMediaKind", () => {
  it.effect("detects by MIME type", () =>
    Effect.gen(function* () {
      expect(yield* detectMediaKind(file("x", "image/png"))).toBe("image");
      expect(yield* detectMediaKind(file("x", "video/quicktime"))).toBe("video");
      expect(yield* detectMediaKind(file("x", "video/webm;codecs=vp9"))).toBe("video");
    }),
  );

  it.effect("falls back to the extension when MIME is empty or generic", () =>
    Effect.gen(function* () {
      for (const ext of ["png", "jpg", "jpeg", "webp", "gif", "avif", "bmp", "heic", "heif"]) {
        expect(yield* detectMediaKind(file(`shot.${ext}`))).toBe("image");
      }
      for (const ext of ["mp4", "webm", "mov", "mkv", "m4v"]) {
        expect(yield* detectMediaKind(file(`clip.${ext.toUpperCase()}`))).toBe("video");
      }
    }),
  );

  it.effect("fails with UnsupportedFileError for other files", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(detectMediaKind(file("notes.txt", "text/plain")));
      expect(Exit.isFailure(exit)).toBe(true);
      const error = yield* Effect.flip(detectMediaKind(file("notes.txt", "text/plain")));
      expect(error).toBeInstanceOf(UnsupportedFileError);
      expect(error._tag).toBe("UnsupportedFileError");
      expect(error.message).toContain("notes.txt");
    }),
  );

  it("rejects SVG, PDF, extensionless names and trailing dots", () => {
    expect(detectMediaKindSync(file("logo.svg", "image/svg+xml"))).toBeNull();
    expect(detectMediaKindSync(file("doc.pdf", "application/pdf"))).toBeNull();
    expect(detectMediaKindSync(file("doc.pdf"))).toBeNull();
    expect(detectMediaKindSync(file("README"))).toBeNull();
    expect(detectMediaKindSync(file("weird."))).toBeNull();
  });

  it("builds an accept attribute covering every extension", () => {
    expect(FILE_INPUT_ACCEPT).toContain("image/png");
    expect(FILE_INPUT_ACCEPT).not.toContain("image/*");
    expect(FILE_INPUT_ACCEPT).toContain(".mkv");
    expect(FILE_INPUT_ACCEPT).toContain(".heic");
    expect(FILE_INPUT_ACCEPT).toContain(".heif");
    expect(FILE_INPUT_ACCEPT).not.toContain("pdf");
  });

  it("opens HEIC sent as application/octet-stream or with an uppercase extension", () => {
    expect(detectMediaKindSync(file("IMG_0042.HEIC", "application/octet-stream"))).toBe("image");
    expect(detectMediaKindSync(file("BURST.HEIF"))).toBe("image");
  });
});

function ftyp(major: string, compatible: readonly string[], size?: number): Uint8Array {
  const text = major + "\0\0\0\0" + compatible.join("");
  const bytes = new Uint8Array(8 + text.length);
  new DataView(bytes.buffer).setUint32(0, size ?? bytes.length);
  bytes.set(
    [..."ftyp"].map((c) => c.charCodeAt(0)),
    4,
  );
  bytes.set(
    [...text].map((c) => c.charCodeAt(0)),
    8,
  );
  return bytes;
}

describe("isHeifContainer", () => {
  it("recognizes HEVC HEIF by major or compatible brand", () => {
    expect(isHeifContainer(ftyp("heic", ["mif1", "heic"]))).toBe(true);
    expect(isHeifContainer(ftyp("mif1", ["MiHE", "miaf", "heic"]))).toBe(true);
    expect(isHeifContainer(ftyp("heix", []))).toBe(true);
    expect(isHeifContainer(ftyp("msf1", ["hevc"]))).toBe(true);
  });

  it("leaves AVIF, MP4, JPEG and short input to the browser", () => {
    expect(isHeifContainer(ftyp("avif", ["mif1", "miaf"]))).toBe(false);
    expect(isHeifContainer(ftyp("isom", ["iso2", "mp41"]))).toBe(false);
    expect(
      isHeifContainer(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])),
    ).toBe(false);
    expect(isHeifContainer(new Uint8Array(8))).toBe(false);
  });

  it("reads compatible brands only inside the ftyp box", () => {
    const box = ftyp("mif1", ["miaf"], 20);
    const withNext = new Uint8Array(box.length + 4);
    withNext.set(box);
    withNext.set(
      [..."heic"].map((c) => c.charCodeAt(0)),
      box.length,
    );
    expect(isHeifContainer(withNext)).toBe(false);
  });
});
