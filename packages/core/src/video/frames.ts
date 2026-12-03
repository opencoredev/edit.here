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
 * `cuts` is every time an edit can cut at, ascending: each frame's start, the end, and 0 when
 * the first frame starts later.
 */
export type FrameTimes = {
  readonly starts: readonly [number, ...number[]];
  readonly timestamps: readonly number[];
  readonly cuts: readonly [number, ...number[]];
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
  return { starts, timestamps: starts, cuts: [...starts, duration], end: duration };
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
  const cuts: [number, ...number[]] = first > 0 ? [0, ...starts, args.end] : [...starts, args.end];
  return { starts, timestamps: sorted, cuts, end: args.end };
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

/**
 * Whether a picture shows at `time`. Sound can run before the first frame or after the last;
 * there the editor works at the playhead's own time instead of a frame's. Any time before the
 * first frame's start is sound, however close: a trim edge on that start parks the playhead a
 * fraction of a microsecond before it, and marking there must not take in the first frame.
 */
export function hasPictureAt(frames: FrameTimes, time: number): boolean {
  return time >= frames.starts[0] && time < frames.end - EPSILON;
}

/**
 * Where an edit at the playhead cuts: the start or end of the frame shown at `time`, or `time`
 * itself where no picture shows.
 */
export function cutAtPlayhead(args: {
  readonly frames: FrameTimes;
  readonly time: number;
  readonly edge: "start" | "end";
}): number {
  const { frames, time } = args;
  if (!hasPictureAt(frames, time)) return time;
  const index = frameAt(frames, time);
  return args.edge === "start" ? frameStart(frames, index) : frameEnd(frames, index);
}

/**
 * The middle of the frame one before or after the one shown at `time`, kept inside the video.
 * Where only sound plays, before the first picture or after the last, a step moves by the nearest
 * frame's length: it leaves the edge picture into that sound while `duration` runs on past it,
 * and lands on the edge picture once it reaches it again. With no sound past the last picture, the
 * end of the media shows that picture, so a step from there counts from it.
 */
export function stepFrameTime(args: {
  readonly frames: FrameTimes;
  readonly time: number;
  readonly direction: 1 | -1;
  /** How long the media runs, sound included. */
  readonly duration: number;
}): number {
  const { frames, direction, duration } = args;
  const last = frames.starts.length - 1;
  const length = (index: number): number => frameEnd(frames, index) - frameStart(frames, index);
  const pictureToEnd = args.time >= frames.end - EPSILON && duration <= frames.end + EPSILON;
  if (!hasPictureAt(frames, args.time) && !pictureToEnd) {
    const before = args.time < frames.starts[0];
    const edge = before ? 0 : last;
    const next = Math.max(0, args.time + direction * length(edge));
    const reached = before ? next >= frames.starts[0] - EPSILON : next < frames.end - EPSILON;
    return reached ? frameMidpoint(frames, edge) : next;
  }
  const target = frameAt(frames, args.time) + direction;
  if (target < 0 && frames.starts[0] > EPSILON) {
    return (Math.max(0, frames.starts[0] - length(0)) + frames.starts[0]) / 2;
  }
  if (target > last && duration > frames.end + EPSILON) {
    return (frames.end + Math.min(duration, frames.end + length(last))) / 2;
  }
  return frameMidpoint(frames, clamp(target, 0, last));
}

/** Index of the last of `sorted` at or before `time`, or -1 when `time` is before them all. */
function lastAtOrBefore(sorted: readonly number[], time: number): number {
  let low = -1;
  let high = sorted.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >>> 1;
    if ((sorted[mid] ?? Infinity) <= time + EPSILON) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * The cut at or before `time` (`toward` -1), at or after it (1), or nearest it (0, ties go
 * later). Kept between the first cut and the end.
 */
export function snapToCut(args: {
  readonly frames: FrameTimes;
  readonly time: number;
  readonly toward: -1 | 0 | 1;
}): number {
  const { cuts } = args.frames;
  const { time, toward } = args;
  const index = lastAtOrBefore(cuts, time);
  const below = cuts[index];
  const above = cuts[index + 1];
  if (below === undefined) return cuts[0];
  if (above === undefined || time - below <= EPSILON || toward < 0) return below;
  if (toward > 0) return above;
  return time - below < above - time ? below : above;
}

/** The next cut after `time` (`direction` 1) or the one before it (-1), kept inside the cuts. */
export function stepCut(args: {
  readonly frames: FrameTimes;
  readonly time: number;
  readonly direction: 1 | -1;
}): number {
  const { cuts } = args.frames;
  const index = lastAtOrBefore(cuts, args.time);
  const onCut = index >= 0 && Math.abs(args.time - (cuts[index] ?? 0)) <= EPSILON;
  const target = args.direction > 0 ? index + 1 : onCut ? index - 1 : index;
  return cuts[clamp(target, 0, cuts.length - 1)] ?? cuts[0];
}

/** Index of the last frame that starts before `time`, else the first frame. */
export function frameBefore(frames: FrameTimes, time: number): number {
  const index = frameAt(frames, time);
  return index > 0 && (frames.starts[index] ?? 0) >= time - EPSILON ? index - 1 : index;
}

/**
 * Close enough to call two reported frame times the same. Browsers round them to microseconds,
 * and distinct packets are at least a tick of the container's clock apart (11 us at 90 kHz).
 */
const SAME_FRAME = 5e-6;

/** How far inside a frame's span a corrective seek aims, clear of the browser's rounding. */
const SEEK_MARGIN = 1e-4;

/** How many frames from `index` on carry the timestamp of frame `index`. */
function sharedRun(frames: FrameTimes, index: number): number {
  const timestamp = frames.timestamps[index];
  if (timestamp === undefined) return 0;
  let end = index + 1;
  while (Math.abs((frames.timestamps[end] ?? Infinity) - timestamp) <= SAME_FRAME) end++;
  return end - index;
}

/**
 * The timestamp shared by several frames when `time` cuts between them (or through one of them),
 * else null. Packets and decoded frames carry only that timestamp, so an export cutting there
 * can't copy packets or trim by time; it has to tell the frames apart by their order.
 */
export function sharedTimestampAt(frames: FrameTimes, time: number): number | null {
  const index = frameAt(frames, time);
  const timestamp = frames.timestamps[index];
  if (timestamp === undefined || time <= timestamp + EPSILON) return null;
  const previous = frames.timestamps[index - 1];
  const shared =
    sharedRun(frames, index) > 1 ||
    (previous !== undefined && Math.abs(previous - timestamp) <= SAME_FRAME);
  return shared ? timestamp : null;
}

/**
 * Tells decoded frames that share a timestamp apart. Call the returned function with each decoded
 * frame's timestamp, in the order the decoder gives them; for the n-th frame of a shared timestamp
 * it returns that frame's span on the editor's timeline (`starts`), and null for a frame whose
 * timestamp is its own.
 */
export function sharedFrameSpans(
  frames: FrameTimes,
): (timestamp: number) => { readonly start: number; readonly end: number } | null {
  // Keyed by the run's last frame, which every timestamp in the run finds; each run is walked once.
  const runs = new Map<number, { readonly index: number; readonly count: number; seen: number }>();
  return (timestamp) => {
    const last = lastAtOrBefore(frames.timestamps, timestamp + SAME_FRAME - EPSILON);
    if (last < 0) return null;
    const at = frames.timestamps[last] ?? Infinity;
    if (Math.abs(at - timestamp) > SAME_FRAME) return null;
    let run = runs.get(last);
    if (run === undefined) {
      let index = last;
      while (Math.abs((frames.timestamps[index - 1] ?? Infinity) - at) <= SAME_FRAME) index--;
      run = { index, count: last - index + 1, seen: 0 };
      runs.set(last, run);
    }
    if (run.count < 2) return null;
    const frame = run.index + Math.min(run.seen, run.count - 1);
    run.seen += 1;
    return { start: frameStart(frames, frame), end: frameEnd(frames, frame) };
  };
}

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

/**
 * The first seek for frame `index`: its middle, or the middle of the part inside `within` when
 * only that part may show (a frame cut through by an edit).
 */
export function startFrameSeek(args: {
  readonly frames: FrameTimes;
  readonly index: number;
  readonly within?: { readonly start: number; readonly end: number } | undefined;
}): FrameSeek {
  const { frames, index, within } = args;
  const start = frameStart(frames, index);
  const end = frameEnd(frames, index);
  const low = within === undefined ? start : clamp(within.start, start, end);
  const high = within === undefined ? end : clamp(within.end, low, end);
  return { index, time: (low + high) / 2, low, high };
}

/**
 * The next seek when the browser presented the frame with timestamp `presented` after `seek`.
 * Browsers don't all show the frame whose time span holds the seek time (Chrome can keep the
 * previous frame of a variable-rate H.264 file until just before the wanted frame ends), so a
 * previous frame first sends the seek to just inside the end of the span, and after that this
 * halves the span toward the wanted frame. Null when the wanted frame shows, the span is used up,
 * or `presented` matches no frame (the browser counts time differently, so there is nothing to
 * steer by).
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
  if (next.high - next.low < SEEK_MARGIN) return null;
  const nearEnd = next.high - 2 * SEEK_MARGIN;
  const time =
    presented < wanted && nearEnd - seek.time > SEEK_MARGIN ? nearEnd : (next.low + next.high) / 2;
  return { index: seek.index, time, ...next };
}
