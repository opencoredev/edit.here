import { Effect, Exit } from "effect";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  detectMediaKind,
  detectMediaKindSync,
  FILE_INPUT_ACCEPT,
  runDetectFileEffect,
  SUPPORTED_EXTENSIONS,
  UnsupportedFileError,
  type FileLike,
} from "../../src/index";

const KNOWN_EXTS = [...SUPPORTED_EXTENSIONS, "svg", "pdf", "txt", "heic", "tiff", "", "png.txt"];
const KNOWN_MIMES = [
  "",
  "image/png",
  "image/jpeg",
  "image/svg+xml",
  "video/mp4",
  "video/webm",
  "application/pdf",
  "text/plain",
  "application/octet-stream",
];

const randomCase = (s: string) =>
  fc
    .array(fc.boolean(), { minLength: s.length, maxLength: s.length })
    .map((flags) =>
      [...s].map((ch, i) => (flags[i] === true ? ch.toUpperCase() : ch.toLowerCase())).join(""),
    );

const nameArb = fc
  .tuple(fc.string({ maxLength: 12 }), fc.constantFrom(...KNOWN_EXTS))
  .map(([stem, ext]) => (ext === "" ? stem : `${stem}.${ext}`));

const fileArb: fc.Arbitrary<FileLike> = fc.record({
  name: fc.oneof(nameArb, fc.string({ maxLength: 20 })),
  type: fc.oneof(fc.constantFrom(...KNOWN_MIMES), fc.string({ maxLength: 20 })),
  size: fc.nat(),
});

const mediaMime = fc
  .tuple(fc.constantFrom("image", "video"), fc.stringMatching(/^[a-z0-9.+-]{1,12}$/))
  .filter(([top, sub]) => !(top === "image" && sub === "svg+xml"))
  .map(([top, sub]) => ({ mime: `${top}/${sub}`, kind: top }));

/** HTML `accept` matching: a `.ext` token matches the name's suffix, `type/*` the MIME's top type. */
function acceptAdmits(accept: string, file: FileLike): boolean {
  const name = file.name.toLowerCase();
  const mime = file.type.toLowerCase();
  return accept.split(",").some((token) => {
    if (token.startsWith(".")) return name.endsWith(token.toLowerCase());
    if (token.endsWith("/*")) return mime.startsWith(token.slice(0, -1));
    return mime === token;
  });
}

describe("file detection invariants", () => {
  it("INV-FD-01: detection is total: any name and MIME string gives image, video or null without throwing", () => {
    fc.assert(
      fc.property(fileArb, (file) => {
        expect([null, "image", "video"]).toContain(detectMediaKindSync(file));
      }),
      { numRuns: 500 },
    );
  });

  it("INV-FD-02: detection ignores letter case in both the MIME type and the file name", () => {
    fc.assert(
      fc.property(
        fileArb.chain((file) =>
          fc.tuple(fc.constant(file), randomCase(file.name), randomCase(file.type)),
        ),
        ([file, name, type]) => {
          expect(detectMediaKindSync({ ...file, name, type })).toBe(detectMediaKindSync(file));
        },
      ),
      { numRuns: 300 },
    );
  });

  it("INV-FD-03: MIME parameters and surrounding spaces do not change the result", () => {
    fc.assert(
      fc.property(
        fileArb,
        fc.stringMatching(/^[a-z]{1,8}=[a-z0-9."]{0,10}$/),
        fc.constantFrom("", " "),
        (file, param, pad) => {
          fc.pre(file.type !== "" && !file.type.includes(";"));
          const withParam = { ...file, type: `${pad}${file.type}${pad};${pad}${param}` };
          expect(detectMediaKindSync(withParam)).toBe(
            detectMediaKindSync({ ...file, type: file.type.trim() }),
          );
        },
      ),
      { numRuns: 300 },
    );
  });

  it("INV-FD-04: a non-SVG image/* or video/* MIME type decides the kind, whatever the name says", () => {
    fc.assert(
      fc.property(mediaMime, fc.oneof(nameArb, fc.string()), ({ mime, kind }, name) => {
        expect(detectMediaKindSync({ name, type: mime, size: 1 })).toBe(kind);
      }),
      { numRuns: 300 },
    );
  });

  it("INV-FD-05: with no MIME type, only the last extension counts, and every supported extension opens", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 10 }),
        fc.constantFrom(...KNOWN_EXTS.filter((e) => e !== "")),
        fc.constantFrom(...SUPPORTED_EXTENSIONS),
        (stem, inner, last) => {
          const kind = detectMediaKindSync({ name: `${stem}.${inner}.${last}`, type: "", size: 1 });
          expect(kind).toBe(detectMediaKindSync({ name: `x.${last}`, type: "", size: 1 }));
          expect(kind).not.toBeNull();
        },
      ),
      { numRuns: 300 },
    );
  });

  it("INV-FD-06: a name with no extension, or ending in a dot, never opens without a media MIME", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[^.]{0,12}$/), fc.boolean(), (stem, trailingDot) => {
        const name = trailingDot ? `${stem}.` : stem;
        expect(detectMediaKindSync({ name, type: "", size: 1 })).toBeNull();
        expect(detectMediaKindSync({ name, type: "application/octet-stream", size: 1 })).toBeNull();
      }),
      { numRuns: 200 },
    );
  });

  it("INV-FD-07: the Effect program agrees with the sync check, failing with UnsupportedFileError carrying the file", () => {
    fc.assert(
      fc.property(fileArb, (file) => {
        const exit = Effect.runSyncExit(detectMediaKind(file));
        const sync = detectMediaKindSync(file);
        expect(Exit.isSuccess(exit)).toBe(sync !== null);
        expect(Exit.isSuccess(exit) ? exit.value : null).toBe(sync);
        const error = Exit.isFailure(exit)
          ? Effect.runSync(Effect.flip(detectMediaKind(file)))
          : null;
        expect(error === null || error instanceof UnsupportedFileError).toBe(true);
        expect(
          error === null || (error.fileName === file.name && error.mimeType === file.type),
        ).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it("INV-FD-08: runDetectFileEffect never rejects and its message names the file and its type", async () => {
    await fc.assert(
      fc.asyncProperty(fileArb, async (file) => {
        const result = await runDetectFileEffect(file);
        expect(result.kind === "supported").toBe(detectMediaKindSync(file) !== null);
        const message = result.kind === "unsupported" ? result.message : null;
        expect(message === null || message.includes(file.name)).toBe(true);
        expect(
          message === null || message.includes(file.type === "" ? "unknown type" : file.type),
        ).toBe(true);
      }),
      { numRuns: 200 },
    );
  });

  it("INV-FD-09: the picker's accept list admits every file that opens by extension alone", () => {
    fc.assert(
      fc.property(nameArb, (name) => {
        const file = { name, type: "", size: 1 };
        expect(detectMediaKindSync(file) === null || acceptAdmits(FILE_INPUT_ACCEPT, file)).toBe(
          true,
        );
      }),
      { numRuns: 300 },
    );
  });

  // The MIME check rejects SVG, but a null from the MIME step falls through to the extension,
  // so an explicit image/svg+xml is overruled by a raster-looking name.
  it("INV-FD-10: a file whose MIME type is image/svg+xml never opens, whatever its name", () => {
    const svgMime = fc
      .tuple(randomCase("image/svg+xml"), fc.constantFrom("", " ", "; charset=utf-8", " ;x=1 "))
      .map(([essence, rest]) => `${essence}${rest}`);
    fc.assert(
      fc.property(fc.oneof(nameArb, fc.string({ maxLength: 20 })), svgMime, fc.nat(), (name, type, size) => {
        expect(detectMediaKindSync({ name, type, size })).toBeNull();
      }),
      { numRuns: 300, examples: [["logo.png", "image/svg+xml", 1]] },
    );
  });

  // #19 dropped `image/*` from the accept list, so a plain SVG is no longer offered, but the
  // `.png` token still admits an SVG whose name ends in .png, which detection then refuses.
  it.fails("CEX-FD-02: every file the picker's accept list admits is one detection opens", () => {
    fc.assert(
      fc.property(fileArb, (file) => {
        expect(!acceptAdmits(FILE_INPUT_ACCEPT, file) || detectMediaKindSync(file) !== null).toBe(
          true,
        );
      }),
      { numRuns: 300, examples: [[{ name: "logo.png", type: "image/svg+xml", size: 1 }]] },
    );
  });
});
