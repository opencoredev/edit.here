import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createInitialVideoSegments,
  createInitialVideoState,
  detectMediaKindSync,
  dragRect,
  FILE_INPUT_ACCEPT,
  firstKeptTime,
  lastKeptTime,
  MIN_SEGMENT_DURATION,
  parseVideoDocumentState,
  setVideoInPoint,
  setVideoOutPoint,
  sourceRectToView,
  splitVideoAtTime,
  viewRectToSource,
  type FileLike,
  type VideoSegment,
} from "../../src/index";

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

/** Whole milliseconds, so generated times carry no rounding noise of their own. */
const ms = (value: number): number => value / 1000;

/** Two kept segments split at `split`, both at least a second long. */
const twoSegments = fc.integer({ min: 2000, max: 60_000 }).chain((duration) =>
  fc.record({
    duration: fc.constant(ms(duration)),
    split: fc.integer({ min: 1000, max: duration - 1000 }).map(ms),
    offset: fc.integer({ min: 1, max: 49 }).map(ms),
  }),
);

describe("fix 77486a4: core invariants from the core climb", () => {
  it("an in or out point within 50 ms of a split keeps at most 50 ms beyond it", () => {
    fc.assert(
      fc.property(twoSegments, ({ duration, split, offset }) => {
        const segments = splitVideoAtTime({
          segments: createInitialVideoSegments({ duration }),
          time: split,
          newId: "b",
        });
        const inTime = split - offset;
        const outTime = split + offset;
        const firstKept = firstKeptTime(setVideoInPoint({ segments, time: inTime, newId: "x" }));
        const lastKept = lastKeptTime(setVideoOutPoint({ segments, time: outTime, newId: "y" }));
        expect(firstKept).not.toBeNull();
        expect(lastKept).not.toBeNull();
        expect(firstKept ?? 0).toBeLessThanOrEqual(inTime);
        expect(firstKept ?? 0).toBeGreaterThanOrEqual(inTime - MIN_SEGMENT_DURATION);
        expect(lastKept ?? 0).toBeGreaterThanOrEqual(outTime);
        expect(lastKept ?? 0).toBeLessThanOrEqual(outTime + MIN_SEGMENT_DURATION);
      }),
    );
  });

  it("a redaction moved straight up or down keeps its horizontal place in the source", () => {
    const span = fc
      .tuple(fc.integer({ min: 0, max: 1000 }), fc.integer({ min: 0, max: 1000 }))
      .filter(([a, b]) => Math.abs(a - b) >= 20)
      .map(([a, b]) => ({ start: ms(Math.min(a, b)), size: ms(Math.abs(a - b)) }));
    fc.assert(
      fc.property(
        span,
        span,
        span,
        fc.boolean(),
        fc.integer({ min: -1000, max: 1000 }),
        (cropX, cropY, boxX, flipX, dy) => {
          const geometry = {
            crop: { x: cropX.start, y: cropY.start, width: cropX.size, height: cropY.size },
            rotation: 0 as const,
            flipX,
          };
          const box = { x: boxX.start, y: 0.4, width: boxX.size, height: 0.1 };
          const view = dragRect({
            rect: sourceRectToView(box, geometry),
            handle: "move",
            dx: 0,
            dy: ms(dy),
          });
          const moved = viewRectToSource(view, geometry);
          expect(moved.x).toBeCloseTo(box.x, 9);
          expect(moved.width).toBeCloseTo(box.width, 9);
        },
      ),
    );
  });

  it("a saved video whose segments go back in time never loads", () => {
    const segmentsArb = fc
      .array(
        fc.record({
          length: fc.oneof(
            fc.integer({ min: 1, max: 999 }),
            fc.integer({ min: 1000, max: 5_000_000 }),
          ),
          jitter: fc.integer({ min: -999, max: 999 }),
          deleted: fc.boolean(),
        }),
        { minLength: 2, maxLength: 6 },
      )
      .map((parts) => {
        // Microseconds: each start sits within the parser's 1 ms tolerance of the previous end.
        let end = 0;
        const segments: VideoSegment[] = parts.map((part, i) => {
          const start = i === 0 ? 0 : end + part.jitter;
          end = Math.max(end, start) + part.length;
          return { id: "s" + i, start: start / 1e6, end: end / 1e6, deleted: part.deleted };
        });
        return { segments, duration: end / 1e6 };
      });
    fc.assert(
      fc.property(segmentsArb, ({ segments, duration }) => {
        const stored = { ...createInitialVideoState(duration), segments };
        const starts = parseVideoDocumentState(stored, duration)?.segments.map((s) => s.start);
        if (starts === undefined) return;
        for (let i = 1; i < starts.length; i++) {
          expect(starts[i]).toBeGreaterThan(starts[i - 1] ?? Number.NEGATIVE_INFINITY);
        }
      }),
    );
  });

  it("a file typed image/svg+xml never opens, whatever its name or how the type is written", () => {
    const extension = fc.constantFrom("", ".svg", ".png", ".PNG", ".jpg", ".webp", ".mp4", ".gif");
    const casing = fc.array(fc.boolean(), { minLength: 13, maxLength: 13 });
    const params = fc.constantFrom("", "; charset=utf-8", ";charset=UTF-8", " ;x=1");
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9_-]{1,12}$/),
        extension,
        casing,
        params,
        (base, ext, upper, param) => {
          const type =
            [..."image/svg+xml"].map((c, i) => (upper[i] === true ? c.toUpperCase() : c)).join("") +
            param;
          expect(detectMediaKindSync({ name: base + ext, type, size: 1 })).toBeNull();
        },
      ),
    );
  });

  it("every file the picker offers is one detection opens", () => {
    const typed = fc.oneof(
      fc.constantFrom(
        { type: "image/svg+xml", ext: ".svg" },
        { type: "image/png", ext: ".png" },
        { type: "image/jpeg", ext: ".jpg" },
        { type: "image/webp", ext: ".webp" },
        { type: "video/mp4", ext: ".mp4" },
        { type: "video/quicktime", ext: ".mov" },
      ),
      fc
        .tuple(fc.constantFrom("image", "video"), fc.stringMatching(/^[a-z][a-z0-9.+-]{0,10}$/))
        .map(([top, sub]) => ({ type: top + "/" + sub, ext: "" })),
    );
    fc.assert(
      fc.property(typed, fc.boolean(), ({ type, ext }, named) => {
        const file = { name: "file" + (named ? ext : ""), type, size: 1 };
        if (!acceptAdmits(FILE_INPUT_ACCEPT, file)) return;
        expect(detectMediaKindSync(file)).not.toBeNull();
      }),
    );
  });
});
