import { describe, expect, it } from "vitest";
import {
  cutAtPlayhead,
  frameAt,
  frameBefore,
  frameEnd,
  frameMidpoint,
  frameStart,
  correctFrameSeek,
  edgePreviewTime,
  findSegmentAt,
  frameTimesFromTimestamps,
  hasPictureAt,
  nudgeTrimEdge,
  sharedFrameSpans,
  setVideoInPoint,
  setVideoOutPoint,
  sharedTimestampAt,
  snapToCut,
  snapTrimEdge,
  startFrameSeek,
  stepCut,
  stepFrameTime,
  trimPreviewTime,
  uniformFrameTimes,
  videoSegmentsEqual,
  type FrameSeek,
  type FrameTimes,
} from "../src/index";

function times(timestamps: readonly number[], end: number): FrameTimes {
  const frames = frameTimesFromTimestamps({ timestamps, end });
  if (frames === null) throw new Error("no frames");
  return frames;
}

describe("frame times from a file", () => {
  it("sorts decode order into presentation order", () => {
    expect(times([0, 0.2, 0.1, 0.3], 0.4).starts).toEqual([0, 0.1, 0.2, 0.3]);
  });

  it("splits a timestamp shared by several frames evenly up to the next frame", () => {
    const { starts } = times([1.08, 1.12, 1.12, 1.2], 1.3);
    expect(starts).toHaveLength(4);
    expect(starts[2]).toBeCloseTo(1.16);
    expect(starts[3]).toBeCloseTo(1.2);
  });

  it("splits a shared last timestamp up to the end", () => {
    const { starts } = times([0, 0.9, 0.9], 1);
    expect(starts[2]).toBeCloseTo(0.95);
  });

  it("drops timestamps at or past the end, and is null without any frame", () => {
    expect(times([0, 0.5, 1], 1).starts).toEqual([0, 0.5]);
    expect(frameTimesFromTimestamps({ timestamps: [Number.NaN, 2], end: 1 })).toBeNull();
  });
});

/** A browser that keeps frame 0 up to 3.4656 and shows frame 2 from 3.4667. */
const browser = (t: number) => (t < 3.4656 ? 3.4 : t < 3.4667 ? 3.4333 : 3.5);
/** A browser that keeps frame 0 until just before frame 1 ends (Chrome on some VFR H.264). */
const late = (t: number) => (t < 3.4995 ? 3.4 : t < 3.5 ? 3.4333 : 3.5);
/** A browser that shows frame 1 only in the first part of its span. */
const early = (t: number) => (t < 3.45 ? 3.4 : t < 3.47 ? 3.4333 : 3.5);

describe("steering a seek onto the wanted frame", () => {
  const vfr = times([3.4, 3.4333, 3.5, 3.5333], 3.6);

  it("stops when the browser shows the wanted frame", () => {
    const seek = startFrameSeek({ frames: vfr, index: 1 });
    expect(seek.time).toBeCloseTo(3.46665);
    expect(correctFrameSeek({ frames: vfr, seek, presented: 3.4333 })).toBeNull();
  });

  it("halves toward the wanted frame until the browser shows it", () => {
    let seek = startFrameSeek({ frames: vfr, index: 1 });
    for (let i = 0; i < 12; i++) {
      const next = correctFrameSeek({ frames: vfr, seek, presented: browser(seek.time) });
      if (next === null) break;
      expect(next.time).toBeGreaterThanOrEqual(3.4333);
      expect(next.time).toBeLessThan(3.5);
      seek = next;
    }
    expect(browser(seek.time)).toBe(3.4333);
  });

  it("tries the end of the wanted frame when the browser keeps the one before", () => {
    let seek = startFrameSeek({ frames: vfr, index: 1 });
    const first = correctFrameSeek({ frames: vfr, seek, presented: late(seek.time) });
    expect(first?.time).toBeCloseTo(3.4998, 6);
    seek = first ?? seek;
    expect(late(seek.time)).toBe(3.4333);
    expect(correctFrameSeek({ frames: vfr, seek, presented: 3.4333 })).toBeNull();
  });

  it("halves back down when the end of the wanted frame shows the next one", () => {
    let seek: FrameSeek = { index: 1, time: 3.44, low: 3.4333, high: 3.5 };
    for (let i = 0; i < 12; i++) {
      const next = correctFrameSeek({ frames: vfr, seek, presented: early(seek.time) });
      if (next === null) break;
      expect(next.time).toBeGreaterThanOrEqual(3.4333);
      expect(next.time).toBeLessThan(3.5);
      seek = next;
    }
    expect(early(seek.time)).toBe(3.4333);
  });

  it("leaves a time it can't match to a frame alone", () => {
    expect(
      correctFrameSeek({
        frames: vfr,
        seek: startFrameSeek({ frames: vfr, index: 1 }),
        presented: 3.45,
      }),
    ).toBeNull();
  });

  it("accepts either frame of a shared timestamp", () => {
    const shared = times([1.08, 1.12, 1.12, 1.2], 1.3);
    expect(
      correctFrameSeek({
        frames: shared,
        seek: startFrameSeek({ frames: shared, index: 2 }),
        presented: 1.12,
      }),
    ).toBeNull();
  });
});

describe("frame lookups", () => {
  // 29.97 fps as an MP4 stores it: frame n starts at n * 1001 / 30000.
  const ntsc = times(
    Array.from({ length: 180 }, (_, n) => (n * 1001) / 30000),
    6.006,
  );

  it("puts in and out points on the file's own frame times", () => {
    const shown = frameAt(ntsc, frameMidpoint(ntsc, 109));
    expect(shown).toBe(109);
    expect(frameEnd(ntsc, 109)).toBe((110 * 1001) / 30000);
    expect(frameStart(ntsc, 37)).toBe((37 * 1001) / 30000);
  });

  it("steps one frame on a variable rate", () => {
    const vfr = times([0, 0.04, 0.1, 0.2, 0.24], 0.3);
    let t = frameMidpoint(vfr, 0);
    const seen: number[] = [];
    for (let i = 0; i < 5; i++) {
      t = stepFrameTime({ frames: vfr, time: t, direction: 1, duration: vfr.end });
      seen.push(frameAt(vfr, t));
    }
    expect(seen).toEqual([1, 2, 3, 4, 4]);
    expect(
      frameAt(vfr, stepFrameTime({ frames: vfr, time: 0, direction: -1, duration: vfr.end })),
    ).toBe(0);
  });

  it("falls back to a constant rate from 0", () => {
    const frames = uniformFrameTimes({ fps: 30, duration: 1 });
    expect(frames.starts).toHaveLength(30);
    expect(frameAt(frames, 0.1)).toBe(3);
    expect(frameEnd(frames, 29)).toBe(1);
  });
});

describe("frames that share a timestamp", () => {
  // Frames 2 and 3 share 0.2 s; the editor shows frame 3 from 0.3 s, so edits can cut between them.
  const frames = times([0, 0.1, 0.2, 0.2, 0.4], 0.5);

  it("lists every frame start and the end as cuts", () => {
    expect(frames.starts).toHaveLength(5);
    expect(frames.starts[3]).toBeCloseTo(0.3, 9);
    expect(frames.cuts).toHaveLength(6);
    expect(frames.cuts[3]).toBeCloseTo(0.3, 9);
    expect(times([0.05, 0.1], 0.2).cuts).toEqual([0, 0.05, 0.1, 0.2]);
    expect(uniformFrameTimes({ fps: 10, duration: 0.25 }).cuts).toEqual([0, 0.1, 0.2, 0.25]);
  });

  it("snaps and steps to the frame between them", () => {
    expect(snapToCut({ frames, time: 0.28, toward: 1 })).toBeCloseTo(0.3, 9);
    expect(snapToCut({ frames, time: 0.28, toward: -1 })).toBe(0.2);
    expect(snapToCut({ frames, time: 0.9, toward: 1 })).toBe(0.5);
    expect(stepCut({ frames, time: 0.2, direction: 1 })).toBeCloseTo(0.3, 9);
    expect(stepCut({ frames, time: frames.starts[3] ?? 0, direction: 1 })).toBe(0.4);
    expect(stepCut({ frames, time: 0.4, direction: -1 })).toBeCloseTo(0.3, 9);
    expect(stepCut({ frames, time: 0, direction: -1 })).toBe(0);
  });

  it("finds the shared timestamp a cut falls inside", () => {
    expect(sharedTimestampAt(frames, frames.starts[3] ?? 0)).toBe(0.2);
    expect(sharedTimestampAt(frames, 0.25)).toBe(0.2);
    expect(sharedTimestampAt(frames, 0.35)).toBe(0.2);
    expect(sharedTimestampAt(frames, 0.2)).toBeNull();
    expect(sharedTimestampAt(frames, 0.4)).toBeNull();
    expect(sharedTimestampAt(frames, 0.15)).toBeNull();
    expect(sharedTimestampAt(uniformFrameTimes({ fps: 10, duration: 0.5 }), 0.25)).toBeNull();
  });

  it("gives decoded frames of a shared timestamp the spans they show in, in order", () => {
    const spanOf = sharedFrameSpans(frames);
    expect(spanOf(0.1)).toBeNull();
    expect(spanOf(0.2)).toEqual({ start: 0.2, end: frames.starts[3] });
    expect(spanOf(0.2 + 1e-7)).toEqual({ start: frames.starts[3], end: 0.4 });
    expect(spanOf(0.2)).toEqual({ start: frames.starts[3], end: 0.4 });
    expect(spanOf(0.4)).toBeNull();
    expect(spanOf(0.7)).toBeNull();
    expect(sharedFrameSpans(times([0, 0.2, 0.2, 0.2], 0.3))(0.2)?.end).toBeCloseTo(
      0.2 + 0.1 / 3,
      9,
    );
  });

  it("lands a trim grip between them and previews the frame it keeps", () => {
    const trim = { in: 0, out: 0.5 };
    const at = (time: number) =>
      snapTrimEdge({ edge: "out", time, trim, duration: 0.5, fps: 50, frames });
    expect(at(0.28)).toBeCloseTo(0.3, 9);
    expect(at(0.33)).toBeCloseTo(0.3, 9);
    const nudged = nudgeTrimEdge({
      edge: "out",
      segments: [
        { id: "a", start: 0, end: 0.2, deleted: false },
        { id: "b", start: 0.2, end: 0.5, deleted: true },
      ],
      trim: { in: 0, out: 0.2 },
      duration: 0.5,
      fps: 50,
      frames,
      direction: 1,
      seconds: false,
    });
    expect(nudged).toBeCloseTo(0.3, 9);
    const t = trimPreviewTime({
      edge: "out",
      segments: [
        { id: "a", start: 0, end: nudged, deleted: false },
        { id: "b", start: nudged, end: 0.5, deleted: true },
      ],
      fps: 50,
      duration: 0.5,
      frames,
    });
    expect(frameAt(frames, t)).toBe(2);
    expect(frameBefore(frames, nudged)).toBe(2);
  });
});

describe("trim edges on real frame times", () => {
  it("lands the start handle on a frame boundary past the shortest clip", () => {
    const frames = times(
      Array.from({ length: 10 }, (_, i) => i * 0.04),
      0.4,
    );
    const at = (time: number) =>
      snapTrimEdge({ edge: "in", time, trim: { in: 0, out: 0.4 }, duration: 0.4, fps: 30, frames });
    expect(at(0.05)).toBeCloseTo(0.08, 9);
    expect(at(0.01)).toBe(0);
  });

  it("previews a clip that starts after the last picture inside that clip", () => {
    const frames = times([0, 0.5, 1, 1.5], 2);
    const segments = [
      { id: "a", start: 0, end: 5, deleted: true },
      { id: "b", start: 5, end: 10, deleted: false },
    ];
    const t = trimPreviewTime({ edge: "in", segments, fps: 2, duration: 10, frames });
    expect(t).toBeGreaterThan(5);
    expect(t).toBeLessThan(10);
  });
});

describe("a long run of frames that share a timestamp", () => {
  it("tells each decoded frame apart in one pass", () => {
    const count = 50_000;
    const frames = times([0, ...Array.from({ length: count }, () => 1)], 2);
    const spanOf = sharedFrameSpans(frames);
    const started = performance.now();
    let last = 0;
    for (let i = 0; i < count; i++) last = spanOf(1)?.start ?? -1;
    expect(performance.now() - started).toBeLessThan(1000);
    expect(last).toBeCloseTo(frameStart(frames, count), 9);
    expect(spanOf(0)).toBeNull();
  });
});

describe("audio-only spans", () => {
  const fps = 30;
  const grid = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => from + i / fps);
  // One second of picture under six seconds of sound, and the same picture starting at 1 s.
  const tail = times(grid(0, 30), 1);
  const lead = times(grid(1, 30), 2);

  it("finds no picture after the last frame or before the first", () => {
    expect(hasPictureAt(tail, 0.5)).toBe(true);
    expect(hasPictureAt(tail, 1)).toBe(false);
    expect(hasPictureAt(tail, 4.5)).toBe(false);
    expect(hasPictureAt(lead, 0.5)).toBe(false);
    expect(hasPictureAt(lead, 1)).toBe(true);
    expect(hasPictureAt(lead, 1.99)).toBe(true);
  });

  it("cuts at the playhead where no picture covers it", () => {
    expect(cutAtPlayhead({ frames: tail, time: 4.5, edge: "end" })).toBe(4.5);
    expect(cutAtPlayhead({ frames: tail, time: 4.5, edge: "start" })).toBe(4.5);
    expect(cutAtPlayhead({ frames: lead, time: 0.5, edge: "start" })).toBe(0.5);
    expect(cutAtPlayhead({ frames: lead, time: 0.25, edge: "end" })).toBe(0.25);
  });

  it("cuts at the frame's edges where a picture shows", () => {
    expect(cutAtPlayhead({ frames: tail, time: 0.51, edge: "start" })).toBeCloseTo(0.5, 9);
    expect(cutAtPlayhead({ frames: tail, time: 0.51, edge: "end" })).toBeCloseTo(16 / fps, 9);
    expect(cutAtPlayhead({ frames: lead, time: 1.99, edge: "end" })).toBe(2);
  });

  const step = (frames: FrameTimes, time: number, direction: 1 | -1, duration = 6) =>
    stepFrameTime({ frames, time, direction, duration });
  const whole = [{ id: "a", start: 0, end: 6, deleted: false }];
  const setEdge = (edge: "in" | "out") => (edge === "in" ? setVideoInPoint : setVideoOutPoint);
  const nudge = (frames: FrameTimes, edge: "in" | "out", time: number, direction: 1 | -1) =>
    nudgeTrimEdge({
      edge,
      segments: setEdge(edge)({ segments: whole, time, newId: "b" }),
      trim: edge === "in" ? { in: time, out: 6 } : { in: 0, out: time },
      duration: 6,
      fps,
      frames,
      direction,
      seconds: false,
    });

  it("steps a frame's length through sound, onto the nearest picture", () => {
    expect(step(tail, 4.5, 1)).toBeCloseTo(4.5 + 1 / fps, 9);
    expect(step(tail, 4.5, -1)).toBeCloseTo(4.5 - 1 / fps, 9);
    expect(frameAt(tail, step(tail, 1.02, -1))).toBe(29);
    expect(step(lead, 0.25, -1)).toBeCloseTo(0.25 - 1 / fps, 9);
    expect(step(lead, 0.25, 1)).toBeCloseTo(0.25 + 1 / fps, 9);
    expect(frameAt(lead, step(lead, 0.99, 1))).toBe(0);
    expect(step(lead, 0.01, -1)).toBe(0);
  });

  it("steps out of the edge picture into the sound beyond it", () => {
    const right = step(tail, frameMidpoint(tail, 29), 1);
    expect(right).toBeCloseTo(1 + 0.5 / fps, 9);
    expect(hasPictureAt(tail, right)).toBe(false);
    expect(step(tail, right, 1)).toBeCloseTo(1 + 1.5 / fps, 9);
    const left = step(lead, frameMidpoint(lead, 0), -1);
    expect(left).toBeCloseTo(1 - 0.5 / fps, 9);
    expect(hasPictureAt(lead, left)).toBe(false);
    expect(step(lead, left, -1)).toBeCloseTo(1 - 1.5 / fps, 9);
  });

  it("stays on the edge picture when no sound runs past it", () => {
    const last = frameMidpoint(tail, 29);
    expect(step(tail, last, 1, 1)).toBe(last);
    expect(step(tail, frameMidpoint(tail, 0), -1)).toBe(frameMidpoint(tail, 0));
  });

  it("steps back from the end of a picture that runs to the end", () => {
    expect(frameAt(tail, step(tail, 1, -1, 1))).toBe(28);
    expect(step(tail, 1, 1, 1)).toBe(frameMidpoint(tail, 29));
  });

  it("parks a trim edge in sound where marking it again keeps the cut", () => {
    const cases = [
      { frames: tail, edge: "out", time: 4.5 },
      { frames: tail, edge: "in", time: 4.5 },
      { frames: lead, edge: "out", time: 0.25 },
      { frames: lead, edge: "in", time: 0.75 },
    ] as const;
    for (const { frames, edge, time } of cases) {
      const segments = setEdge(edge)({ segments: whole, time, newId: "b" });
      const shown = trimPreviewTime({ edge, segments, fps, duration: 6, frames });
      expect(hasPictureAt(frames, shown)).toBe(false);
      expect(Math.abs(shown - time)).toBeLessThan(1e-6);
      expect(findSegmentAt(segments, shown)?.deleted).toBe(false);
      const cut = cutAtPlayhead({ frames, time: shown, edge: edge === "in" ? "start" : "end" });
      const marked = setEdge(edge)({ segments, time: cut, newId: "c" });
      expect(videoSegmentsEqual(marked, segments)).toBe(true);
    }
  });

  it("parks an out point on the first picture's start in the sound before it", () => {
    const segments = setVideoOutPoint({ segments: whole, time: 1, newId: "b" });
    const shown = trimPreviewTime({ edge: "out", segments, fps, duration: 6, frames: lead });
    expect(shown).toBeLessThan(1);
    expect(hasPictureAt(lead, shown)).toBe(false);
    const cut = cutAtPlayhead({ frames: lead, time: shown, edge: "end" });
    const marked = setVideoOutPoint({ segments, time: cut, newId: "c" });
    expect(videoSegmentsEqual(marked, segments)).toBe(true);
  });

  it("nudges a trim edge one frame through sound, stopping at the picture's edge", () => {
    expect(nudge(lead, "in", 0.75, 1)).toBeCloseTo(0.75 + 1 / fps, 9);
    expect(nudge(lead, "in", 0.75, -1)).toBeCloseTo(0.75 - 1 / fps, 9);
    expect(nudge(lead, "out", 0.25, 1)).toBeCloseTo(0.25 + 1 / fps, 9);
    expect(nudge(lead, "in", 0.99, 1)).toBeCloseTo(1, 9);
    expect(nudge(lead, "in", 1, -1)).toBeCloseTo(1 - 1 / fps, 9);
    expect(nudge(tail, "out", 1.01, -1)).toBeCloseTo(1, 9);
    expect(nudge(tail, "out", 4.5, -1)).toBeCloseTo(4.5 - 1 / fps, 9);
  });

  it("drags a trim handle to any time in sound before the first picture", () => {
    const trim = { in: 0, out: 6 };
    const at = (edge: "in" | "out", time: number) =>
      snapTrimEdge({ edge, time, trim, duration: 6, fps, frames: lead });
    expect(at("out", 0.25)).toBeCloseTo(0.25, 9);
    expect(at("in", 0.75)).toBeCloseTo(0.75, 9);
    expect(at("in", 1.51)).toBeCloseTo(1.5, 9);
  });
});

describe("frames microseconds apart", () => {
  // Keyframe 30 at 1.000000 s and frame 31 at 1.000056 s: two pictures, not one shared timestamp.
  const dense = times(
    Array.from({ length: 60 }, (_, i) => (i === 31 ? 1.000056 : i / 30)),
    2,
  );

  it("keeps seeking when the browser shows the frame 56 microseconds earlier", () => {
    const seek = startFrameSeek({ frames: dense, index: 31 });
    expect(correctFrameSeek({ frames: dense, seek, presented: 1 })).not.toBeNull();
    expect(correctFrameSeek({ frames: dense, seek, presented: 1.000056 })).toBeNull();
  });

  it("previews the last frame an out point on the next one keeps", () => {
    const time = frameStart(dense, 31);
    const shown = edgePreviewTime({ frames: dense, edge: "out", kept: { start: 0, end: time } });
    expect(frameAt(dense, shown)).toBe(30);
    expect(shown).toBeLessThan(time);
  });

  it("does not treat them as a shared timestamp", () => {
    expect(sharedTimestampAt(dense, 1.03)).toBeNull();
    expect(sharedFrameSpans(dense)(1.000056)).toBeNull();
  });
});
