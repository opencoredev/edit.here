import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createInitialVideoState,
  firstKeptTime,
  lastKeptTime,
  MIN_SEGMENT_DURATION,
  parseVideoDocumentState,
  setVideoInPoint,
  setVideoOutPoint,
  type VideoSegment,
} from "../../src/index";

/** Whole milliseconds, so generated times carry no rounding noise of their own. */
const ms = (value: number): number => value / 1000;

/**
 * A timeline of segments, short ones (under 100 ms) included, each kept or cut, plus one segment
 * and an offset under 50 ms from its start or end, where an in or out point backs off.
 */
const timeline = fc
  .array(
    fc.record({
      length: fc.oneof(fc.integer({ min: 2, max: 99 }), fc.integer({ min: 100, max: 5000 })),
      deleted: fc.boolean(),
    }),
    { minLength: 2, maxLength: 6 },
  )
  .chain((parts) => {
    let end = 0;
    const segments: VideoSegment[] = parts.map((part, i) => {
      const start = end;
      end += part.length;
      return { id: "s" + i, start: ms(start), end: ms(end), deleted: part.deleted };
    });
    return fc.record({
      segments: fc.constant(segments),
      index: fc.integer({ min: 0, max: segments.length - 1 }),
      offset: fc.integer({ min: 1, max: 49 }),
    });
  })
  .filter(
    ({ segments, index, offset }) =>
      ms(offset) < (segments[index]?.end ?? 0) - (segments[index]?.start ?? 0),
  );

describe("fix 559ebe2: review of the core invariant fixes", () => {
  it("an in point never keeps media from before the segment it lands in", () => {
    fc.assert(
      fc.property(timeline, ({ segments, index, offset }) => {
        const containing = segments[index];
        if (containing === undefined) return;
        const time = containing.end - ms(offset);
        // An in point this close to the end of the video is ignored outright.
        if ((segments.at(-1)?.end ?? 0) - time < MIN_SEGMENT_DURATION) return;
        const kept = firstKeptTime(setVideoInPoint({ segments, time, newId: "x" }));
        if (kept === null) return;
        expect(kept).toBeGreaterThanOrEqual(containing.start - 1e-9);
      }),
    );
  });

  it("an out point never keeps media from after the segment it lands in", () => {
    fc.assert(
      fc.property(timeline, ({ segments, index, offset }) => {
        const containing = segments[index];
        if (containing === undefined) return;
        const time = containing.start + ms(offset);
        // An out point this close to the start of the video is ignored outright.
        if (time < MIN_SEGMENT_DURATION) return;
        const kept = lastKeptTime(setVideoOutPoint({ segments, time, newId: "y" }));
        if (kept === null) return;
        expect(kept).toBeLessThanOrEqual(containing.end + 1e-9);
      }),
    );
  });

  it("a saved video whose segment ends go back in time never loads", () => {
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
          end = start + part.length;
          return { id: "s" + i, start: start / 1e6, end: end / 1e6, deleted: part.deleted };
        });
        return { segments, duration: end / 1e6 };
      });
    fc.assert(
      fc.property(segmentsArb, ({ segments, duration }) => {
        const stored = { ...createInitialVideoState(duration), segments };
        const ends = parseVideoDocumentState(stored, duration)?.segments.map((s) => s.end);
        if (ends === undefined) return;
        for (let i = 1; i < ends.length; i++) {
          expect(ends[i]).toBeGreaterThan(ends[i - 1] ?? Number.NEGATIVE_INFINITY);
        }
      }),
    );
  });
});
