/**
 * Where each frame of a video shows, read from the file, so steps, splits and in and out points
 * land on the frames the viewer shows even when the rate is fractional (29.97) or varies over the
 * file. Pure; no DOM.
 */
import { clamp } from "../operations";

/**
 * A video's frames in presentation order. `starts` is when each one starts showing, strictly
 * ascending; `end` is when the last one stops. `timestamps` is each frame's own timestamp in
 * the file, the time a browser reports for it; frames that share one show one after another.
 */
export type FrameTimes = {
  readonly starts: readonly [number, ...number[]];
  readonly timestamps: readonly number[];
  readonly end: number;
};

/** Float noise allowed when a time is compared with a frame start (frames last 4 ms or more). */
const EPSILON = 1e-6;

/** Frames at a constant `fps` from 0, for a file whose own frame times can't be read. */
export function uniformFrameTimes(args: {
  readonly fps: number;
  readonly duration: number;
}): FrameTimes {
  const { fps, duration } = args;
  const count = Math.max(1, Math.ceil(duration * fps - EPSILON));
  const starts: [number, ...number[]] = [
    0,
    ...Array.from({ length: count - 1 }, (_, i) => (i + 1) / fps),
  ];
  return { starts, timestamps: starts, end: duration };
}

/**
 * Frame times from a track's packet timestamps, in any order (decode order puts B-frames out of
 * presentation order). Frames that share a timestamp split the time up to the next frame evenly,
 * which is how browsers show them. Null when no frame starts before `end`.
 */
export function frameTimesFromTimestamps(args: {
  readonly timestamps: readonly number[];
  readonly end: number;
}): FrameTimes | null {
  const sorted = args.timestamps
    .filter((t) => Number.isFinite(t) && t < args.end)
    .toSorted((a, b) => a - b);
  const [first] = sorted;
  if (first === undefined) return null;
  const starts: [number, ...number[]] = [first];
  let runStart = 0;
  for (let i = 1; i <= sorted.length; i++) {
    const t = sorted[i];
    const begin = sorted[runStart] ?? first;
    if (t !== undefined && t - begin <= EPSILON) continue;
    const next = t ?? args.end;
    const count = i - runStart;
    for (let k = runStart === 0 ? 1 : 0; k < count; k++)
      starts.push(begin + ((next - begin) * k) / count);
    runStart = i;
  }
  return { starts, timestamps: sorted, end: args.end };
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

/** Close enough to call two reported frame times the same (browsers round them to microseconds). */
const SAME_FRAME = 1e-4;

/**
 * A seek aimed at showing frame `index`: the time to seek to, inside `low` to `high` where the
 * frame should show.
 */
export type FrameSeek = {
  readonly index: number;
  readonly time: number;
  readonly low: number;
  readonly high: number;
};

/** The first seek for frame `index`: its middle. */
export function startFrameSeek(frames: FrameTimes, index: number): FrameSeek {
  const low = frameStart(frames, index);
  const high = frameEnd(frames, index);
  return { index, time: (low + high) / 2, low, high };
}

/**
 * The next seek when the browser presented the frame with timestamp `presented` after `seek`.
 * Browsers don't all show the frame whose time span holds the seek time (Chrome can keep the
 * previous frame of a variable-rate H.264 file far past its end), so this halves the span toward
 * the wanted frame. Null when the wanted frame shows, the span is used up, or `presented` matches
 * no frame (the browser counts time differently, so there is nothing to steer by).
 */
export function correctFrameSeek(args: {
  readonly frames: FrameTimes;
  readonly seek: FrameSeek;
  readonly presented: number;
}): FrameSeek | null {
  const { frames, seek, presented } = args;
  const shown = frames.timestamps[frameAt(frames, presented)];
  const wanted = frames.timestamps[seek.index];
  if (shown === undefined || wanted === undefined) return null;
  if (Math.abs(shown - presented) > SAME_FRAME || Math.abs(wanted - presented) <= SAME_FRAME) {
    return null;
  }
  const next =
    presented < wanted ? { low: seek.time, high: seek.high } : { low: seek.low, high: seek.time };
  if (next.high - next.low < SAME_FRAME) return null;
  return { index: seek.index, time: (next.low + next.high) / 2, ...next };
}
