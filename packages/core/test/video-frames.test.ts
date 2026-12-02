import { describe, expect, it } from "vitest";
import {
  frameAt,
  frameBefore,
  frameEnd,
  frameMidpoint,
  frameStart,
  correctFrameSeek,
  frameTimesFromTimestamps,
  nudgeTrimEdge,
  snapToCut,
  snapTrimEdge,
  startFrameSeek,
  stepCut,
  stepFrameTime,
  trimPreviewTime,
  uniformFrameTimes,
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
      t = stepFrameTime({ frames: vfr, time: t, direction: 1 });
      seen.push(frameAt(vfr, t));
    }
    expect(seen).toEqual([1, 2, 3, 4, 4]);
    expect(frameAt(vfr, stepFrameTime({ frames: vfr, time: 0, direction: -1 }))).toBe(0);
  });

  it("falls back to a constant rate from 0", () => {
    const frames = uniformFrameTimes({ fps: 30, duration: 1 });
    expect(frames.starts).toHaveLength(30);
    expect(frameAt(frames, 0.1)).toBe(3);
    expect(frameEnd(frames, 29)).toBe(1);
  });
});

describe("frames that share a timestamp are cut together", () => {
  // Frames 2 and 3 share 0.2 s: an export keeps or drops both, so no edit lands between them.
  const frames = times([0, 0.1, 0.2, 0.2, 0.4], 0.5);

  it("lists each distinct timestamp and the end as cuts", () => {
    expect(frames.starts).toHaveLength(5);
    expect(frames.starts[3]).toBeCloseTo(0.3, 9);
    expect(frames.cuts).toEqual([0, 0.1, 0.2, 0.4, 0.5]);
    expect(times([0.05, 0.1], 0.2).cuts).toEqual([0, 0.05, 0.1, 0.2]);
    expect(uniformFrameTimes({ fps: 10, duration: 0.25 }).cuts).toEqual([0, 0.1, 0.2, 0.25]);
  });

  it("snaps a time inside the group to the group's edges", () => {
    expect(snapToCut({ frames, time: 0.3, toward: 1 })).toBe(0.4);
    expect(snapToCut({ frames, time: 0.3, toward: -1 })).toBe(0.2);
    expect(snapToCut({ frames, time: 0.29, toward: 0 })).toBe(0.2);
    expect(snapToCut({ frames, time: 0.31, toward: 0 })).toBe(0.4);
    expect(snapToCut({ frames, time: 0.1, toward: 1 })).toBe(0.1);
    expect(snapToCut({ frames, time: 0.9, toward: 1 })).toBe(0.5);
  });

  it("steps over the group as one unit and stops at the ends", () => {
    expect(stepCut({ frames, time: 0.2, direction: 1 })).toBe(0.4);
    expect(stepCut({ frames, time: 0.4, direction: -1 })).toBe(0.2);
    expect(stepCut({ frames, time: 0.3, direction: -1 })).toBe(0.2);
    expect(stepCut({ frames, time: 0.5, direction: 1 })).toBe(0.5);
    expect(stepCut({ frames, time: 0, direction: -1 })).toBe(0);
  });

  it("puts an out point on the first frame of the group past the whole group", () => {
    const out = snapToCut({ frames, time: frameEnd(frames, 2), toward: 1 });
    expect(out).toBe(0.4);
    expect(frameBefore(frames, out)).toBe(3);
    expect(frameBefore(frames, 0.35)).toBe(3);
    expect(frameBefore(frames, 0)).toBe(0);
  });

  it("never lands a trim grip between the frames of the group", () => {
    const trim = { in: 0, out: 0.5 };
    const at = (time: number) =>
      snapTrimEdge({ edge: "out", time, trim, duration: 0.5, fps: 50, frames });
    expect(at(0.28)).toBe(0.2);
    expect(at(0.33)).toBe(0.4);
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
    expect(nudged).toBe(0.4);
  });

  it("previews the last frame of the group at an out point after it", () => {
    const t = trimPreviewTime({
      edge: "out",
      segments: [
        { id: "a", start: 0, end: 0.4, deleted: false },
        { id: "b", start: 0.4, end: 0.5, deleted: true },
      ],
      fps: 50,
      duration: 0.5,
      frames,
    });
    expect(frameAt(frames, t)).toBe(3);
  });
});
