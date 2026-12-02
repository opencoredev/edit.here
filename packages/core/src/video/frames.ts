/**
 * Where each frame of a video starts, read from the file, so steps, splits and in and out points
 * land on the frames the viewer shows even when the rate is fractional (29.97) or varies over the
 * file. Pure; no DOM.
 */
import { clamp } from "../operations";

/** A video's frames: when each one starts showing, ascending, and when the last one stops. */
export type FrameTimes = {
  readonly starts: readonly [number, ...number[]];
  readonly end: number;
};

/** Float noise allowed when a time is compared with a frame start (frames last 4 ms or more). */
const EPSILON = 1e-6;

/** Frames at a constant `fps` from 0, for a file whose own frame times can't be read. */
export function uniformFrameTimes(args: { readonly fps: number; readonly duration: number }): FrameTimes {
  const { fps, duration } = args;
  const count = Math.max(1, Math.ceil(duration * fps - EPSILON));
  return {
    starts: [0, ...Array.from({ length: count - 1 }, (_, i) => (i + 1) / fps)],
    end: duration,
  };
}

/**
 * Frame times from a track's packet timestamps, in any order (decode order puts B-frames out of
 * presentation order). Null when no frame starts before `end`.
 */
export function frameTimesFromTimestamps(args: {
  readonly timestamps: readonly number[];
  readonly end: number;
}): FrameTimes | null {
  const [first, ...rest] = [
    ...new Set(args.timestamps.filter((t) => Number.isFinite(t) && t < args.end)),
  ].toSorted((a, b) => a - b);
  return first === undefined ? null : { starts: [first, ...rest], end: args.end };
}

/** Index of the frame shown at `time`: the last one starting at or before it, else the first. */
export function frameAt(frames: FrameTimes, time: number): number {
  const { starts } = frames;
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    if ((starts[mid] ?? Infinity) <= time + EPSILON) low = mid;
    else high = mid - 1;
  }
  return low;
}

/** When frame `index` starts showing (clamped to the first and last frame). */
export function frameStart(frames: FrameTimes, index: number): number {
  return frames.starts[clamp(index, 0, frames.starts.length - 1)] ?? frames.starts[0];
}

/** When frame `index` stops showing: the next frame's start, or the end for the last frame. */
export function frameEnd(frames: FrameTimes, index: number): number {
  return frames.starts[clamp(index, 0, frames.starts.length - 1) + 1] ?? frames.end;
}

/**
 * The middle of frame `index`, which seeks reliably in browsers (seeking exactly to a frame
 * boundary can land on the previous frame).
 */
export function frameMidpoint(frames: FrameTimes, index: number): number {
  return (frameStart(frames, index) + frameEnd(frames, index)) / 2;
}

/** The middle of the frame one before or after the one shown at `time`, kept inside the video. */
export function stepFrameTime(args: {
  readonly frames: FrameTimes;
  readonly time: number;
  readonly direction: 1 | -1;
}): number {
  const { frames } = args;
  const target = clamp(frameAt(frames, args.time) + args.direction, 0, frames.starts.length - 1);
  return frameMidpoint(frames, target);
}
