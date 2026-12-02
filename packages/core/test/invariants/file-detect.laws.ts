import { Effect, Exit } from "effect";
import * as fc from "fast-check";
import {
  detectMediaKind,
  detectMediaKindSync,
  FILE_INPUT_ACCEPT,
  runDetectFileEffect,
  SUPPORTED_EXTENSIONS,
  UnsupportedFileError,
  type FileLike,
} from "../../src/index";
import { counterexample, law } from "./law";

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

const svgMime = fc
  .tuple(randomCase("image/svg+xml"), fc.constantFrom("", " ", "; charset=utf-8", " ;x=1 "))
  .map(([essence, rest]) => `${essence}${rest}`);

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

export const laws = [
  law({
    id: "INV-FD-01",
    claim:
      "detection is total: any name and MIME string gives image, video or null without throwing",
    arb: fileArb,
    holds: (file) => [null, "image", "video"].includes(detectMediaKindSync(file)),
    numRuns: 500,
  }),
  law({
    id: "INV-FD-02",
    claim: "detection ignores letter case in both the MIME type and the file name",
    arb: fileArb.chain((file) =>
      fc.tuple(fc.constant(file), randomCase(file.name), randomCase(file.type)),
    ),
    holds: ([file, name, type], check) =>
      check.is(detectMediaKindSync({ ...file, name, type }), detectMediaKindSync(file)),
    numRuns: 300,
  }),
  law({
    id: "INV-FD-03",
    claim: "MIME parameters and surrounding spaces do not change the result",
    arb: fc.tuple(
      fileArb,
      fc.stringMatching(/^[a-z]{1,8}=[a-z0-9."]{0,10}$/),
      fc.constantFrom("", " "),
    ),
    pre: ([file]) => file.type !== "" && !file.type.includes(";"),
    holds: ([file, param, pad], check) => {
      const withParam = { ...file, type: `${pad}${file.type}${pad};${pad}${param}` };
      check.is(
        detectMediaKindSync(withParam),
        detectMediaKindSync({ ...file, type: file.type.trim() }),
      );
    },
    numRuns: 300,
  }),
  law({
    id: "INV-FD-04",
    claim: "a non-SVG image/* or video/* MIME type decides the kind, whatever the name says",
    arb: fc.tuple(mediaMime, fc.oneof(nameArb, fc.string())),
    holds: ([{ mime, kind }, name], check) =>
      check.is(detectMediaKindSync({ name, type: mime, size: 1 }), kind),
    numRuns: 300,
  }),
  law({
    id: "INV-FD-05",
    claim: "with no MIME type, only the last extension counts, and every supported extension opens",
    arb: fc.tuple(
      fc.string({ maxLength: 10 }),
      fc.constantFrom(...KNOWN_EXTS.filter((e) => e !== "")),
      fc.constantFrom(...SUPPORTED_EXTENSIONS),
    ),
    holds: ([stem, inner, last], check) => {
      const kind = detectMediaKindSync({ name: `${stem}.${inner}.${last}`, type: "", size: 1 });
      check.is(kind, detectMediaKindSync({ name: `x.${last}`, type: "", size: 1 }));
      check(kind !== null, "a supported extension opens");
    },
    numRuns: 300,
  }),
  law({
    id: "INV-FD-06",
    claim: "a name with no extension, or ending in a dot, never opens without a media MIME",
    arb: fc.tuple(fc.stringMatching(/^[^.]{0,12}$/), fc.boolean()),
    holds: ([stem, trailingDot], check) => {
      const name = trailingDot ? `${stem}.` : stem;
      check.is(detectMediaKindSync({ name, type: "", size: 1 }), null);
      check.is(detectMediaKindSync({ name, type: "application/octet-stream", size: 1 }), null);
    },
    numRuns: 200,
  }),
  law({
    id: "INV-FD-07",
    claim:
      "the Effect program agrees with the sync check, failing with UnsupportedFileError carrying the file",
    arb: fileArb,
    holds: (file, check) => {
      const exit = Effect.runSyncExit(detectMediaKind(file));
      const sync = detectMediaKindSync(file);
      check.is(Exit.isSuccess(exit), sync !== null);
      check.is(Exit.isSuccess(exit) ? exit.value : null, sync);
      const error = Exit.isFailure(exit)
        ? Effect.runSync(Effect.flip(detectMediaKind(file)))
        : null;
      check(
        error === null || error instanceof UnsupportedFileError,
        "fails with UnsupportedFileError",
      );
      check(
        error === null || (error.fileName === file.name && error.mimeType === file.type),
        "the error carries the file name and type",
      );
    },
    numRuns: 300,
  }),
  law({
    id: "INV-FD-08",
    claim: "runDetectFileEffect never rejects and its message names the file and its type",
    arb: fileArb,
    holds: async (file, check) => {
      const result = await runDetectFileEffect(file);
      check.is(result.kind === "supported", detectMediaKindSync(file) !== null);
      const message = result.kind === "unsupported" ? result.message : null;
      check(message === null || message.includes(file.name), "the message names the file");
      check(
        message === null || message.includes(file.type === "" ? "unknown type" : file.type),
        "the message names the type",
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-FD-09",
    claim: "the picker's accept list admits every file that opens by extension alone",
    arb: nameArb,
    holds: (name) => {
      const file = { name, type: "", size: 1 };
      return detectMediaKindSync(file) === null || acceptAdmits(FILE_INPUT_ACCEPT, file);
    },
    numRuns: 300,
  }),
  // The MIME check rejects SVG, but a null from the MIME step falls through to the extension,
  // so an explicit image/svg+xml is overruled by a raster-looking name.
  law<[string, string, number]>({
    id: "INV-FD-10",
    claim: "a file whose MIME type is image/svg+xml never opens, whatever its name",
    arb: fc.tuple(fc.oneof(nameArb, fc.string({ maxLength: 20 })), svgMime, fc.nat()),
    holds: ([name, type, size], check) => check.is(detectMediaKindSync({ name, type, size }), null),
    pins: [["logo.png", "image/svg+xml", 1]],
    numRuns: 300,
  }),
  // #19 dropped `image/*` from the accept list, so a plain SVG is no longer offered, but the
  // `.png` token still admits an SVG whose name ends in .png, which detection then refuses.
  counterexample<[FileLike]>({
    id: "CEX-FD-02",
    claim: "every file the picker's accept list admits is one detection opens",
    arb: fc.tuple(fileArb),
    holds: ([file]) => !acceptAdmits(FILE_INPUT_ACCEPT, file) || detectMediaKindSync(file) !== null,
    pin: [{ name: "logo.png", type: "image/svg+xml", size: 1 }],
    numRuns: 300,
  }),
];
