import { describe, expect, it } from "vitest";
import { frameStartingAt, stagedProgress, type FrameTimes } from "../src/index";

const TOLERANCE = 5e-4;

function times(starts: readonly [number, ...number[]], end: number): FrameTimes {
  return { starts, timestamps: starts, cuts: [...starts, end], end };
}

const rounded = (values: readonly number[]) => values.map((value) => Number(value.toFixed(9)));

describe("frameStartingAt", () => {
  const frames = times([0, 0.04, 0.08], 0.12);

  it("names a frame start and the end of the track", () => {
    expect(frameStartingAt(frames, 0.04, TOLERANCE)).toBe(1);
    expect(frameStartingAt(frames, 0.12, TOLERANCE)).toBe(3);
  });

  it("accepts a time within the tolerance of one boundary", () => {
    expect(frameStartingAt(frames, 0.0804, TOLERANCE)).toBe(2);
    expect(frameStartingAt(frames, 0.1196, TOLERANCE)).toBe(3);
  });

  it("is null between boundaries", () => {
    expect(frameStartingAt(frames, 0.06, TOLERANCE)).toBeNull();
  });

  it("keeps a cut at the start of a last frame shorter than the tolerance", () => {
    const short = times([0, 0.04, 2.96], 2.9604);
    expect(frameStartingAt(short, 2.96, TOLERANCE)).toBe(2);
    expect(frameStartingAt(short, 2.9604, TOLERANCE)).toBe(3);
  });

  it("declines a time near two boundaries that matches neither exactly", () => {
    const short = times([0, 0.04, 2.96], 2.9604);
    expect(frameStartingAt(short, 2.9602, TOLERANCE)).toBeNull();
    const close = times([0, 0.0003, 0.04], 0.08);
    expect(frameStartingAt(close, 0.0001, TOLERANCE)).toBeNull();
  });

  it("declines a time two boundaries equal", () => {
    expect(frameStartingAt(times([0, 0.04, 0.04], 0.08), 0.04, TOLERANCE)).toBeNull();
  });
});

describe("stagedProgress", () => {
  it("never moves backward when a later attempt starts over", () => {
    const shown: number[] = [];
    const progress = stagedProgress((fraction) => shown.push(fraction));
    progress.report(0.5);
    progress.report(0.9);
    progress.restart();
    progress.report(0);
    progress.report(0.5);
    progress.report(1);
    expect(rounded(shown)).toEqual([0.5, 0.9, 0.95, 1]);
  });

  it("drops repeats, regressions and out-of-range values", () => {
    const shown: number[] = [];
    const progress = stagedProgress((fraction) => shown.push(fraction));
    progress.report(0.4);
    progress.report(0.4);
    progress.report(0.2);
    progress.report(Number.NaN);
    progress.report(2);
    expect(shown).toEqual([0.4, 1]);
  });

  it("starts the first attempt at zero", () => {
    const shown: number[] = [];
    const progress = stagedProgress((fraction) => shown.push(fraction));
    progress.restart();
    progress.report(0.25);
    expect(shown).toEqual([0.25]);
  });
});
