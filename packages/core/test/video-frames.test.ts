import { describe, expect, it } from "vitest";
import {
  frameAt,
  frameEnd,
  frameMidpoint,
  frameStart,
  correctFrameSeek,
  frameTimesFromTimestamps,
  startFrameSeek,
  stepFrameTime,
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

describe("steering a seek onto the wanted frame", () => {
  const vfr = times([3.4, 3.4333, 3.5, 3.5333], 3.6);

  it("stops when the browser shows the wanted frame", () => {
    const seek = startFrameSeek(vfr, 1);
    expect(seek.time).toBeCloseTo(3.46665);
    expect(correctFrameSeek({ frames: vfr, seek, presented: 3.4333 })).toBeNull();
  });

  it("halves toward the wanted frame until the browser shows it", () => {
    let seek = startFrameSeek(vfr, 1);
    // The browser keeps frame 0 up to 3.4656 and shows frame 2 from 3.4667.
    const browser = (t: number) => (t < 3.4656 ? 3.4 : t < 3.4667 ? 3.4333 : 3.5);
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
      correctFrameSeek({ frames: vfr, seek: startFrameSeek(vfr, 1), presented: 3.45 }),
    ).toBeNull();
  });

  it("accepts either frame of a shared timestamp", () => {
    const shared = times([1.08, 1.12, 1.12, 1.2], 1.3);
    expect(
      correctFrameSeek({ frames: shared, seek: startFrameSeek(shared, 2), presented: 1.12 }),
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
