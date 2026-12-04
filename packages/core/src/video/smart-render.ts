/**
 * Smart rendering: which output frames an export copies as the source's own packets and which it
 * re-encodes. Only frames that change, or that can't be decoded without a picture the edit cut
 * away, are encoded; everything else keeps its bytes. Pure; frames are indices in presentation
 * order.
 */

import type { FrameTimes } from "./frames";

/** A video track's packets: the frames that are keyframes, and each packet's frame in decode order. */
export type GopMap = {
  readonly keyframes: readonly number[];
  readonly decode: readonly number[];
};

/** Source frames [first, end) in output order; `copy` is false when the edit changes them. */
export type SmartRange = {
  readonly first: number;
  readonly end: number;
  readonly copy: boolean;
};

/** Source frames [first, end) the export copies as packets or encodes, in output order. */
export type SmartSegment = {
  readonly kind: "copy" | "encode";
  readonly first: number;
  readonly end: number;
};

/**
 * End of the longest run of frames from `key` that the packets from `key` on, in decode order,
 * present with nothing missing or extra: a B-frame shown before the limit can wait on a picture
 * after it, and that picture can't come along.
 */
function copyEnd(args: {
  readonly gop: GopMap;
  readonly keys: ReadonlySet<number>;
  readonly start: number;
  readonly key: number;
  readonly limit: number;
}): number {
  const { gop, keys, start, key, limit } = args;
  let best = key;
  let last = key - 1;
  let count = 0;
  for (let p = start; p < gop.decode.length; p++) {
    const frame = gop.decode[p] ?? -1;
    if (p > start && keys.has(frame)) break;
    if (frame < key || frame >= limit) break;
    count++;
    last = Math.max(last, frame);
    if (last - key + 1 === count) best = last + 1;
  }
  return best;
}

/**
 * The frame that starts at `time` (the frame count for the end of the track). A boundary equal to
 * `time` wins; otherwise the one boundary within `tolerance`. Null when none is that close, or
 * when two are and neither is exact: a tolerance must not pick between them, or a cut could keep
 * a frame it removed.
 */
export function frameStartingAt(
  frames: FrameTimes,
  time: number,
  tolerance: number,
): number | null {
  const boundaries = [...frames.starts, frames.end];
  const exact = boundaries.flatMap((boundary, index) => (boundary === time ? [index] : []));
  const near =
    exact.length > 0
      ? exact
      : boundaries.flatMap((boundary, index) =>
          Math.abs(boundary - time) <= tolerance ? [index] : [],
        );
  return near.length === 1 ? (near[0] ?? null) : null;
}

export function planSmartRender(args: {
  readonly gop: GopMap;
  readonly ranges: readonly SmartRange[];
}): SmartSegment[] {
  const { gop } = args;
  const keys = new Set(gop.keyframes);
  const sortedKeys = [...keys].toSorted((a, b) => a - b);
  const position = new Map(gop.decode.map((frame, index) => [frame, index]));
  const runs: SmartRange[] = [];
  for (const range of args.ranges) {
    const last = runs.at(-1);
    if (last?.copy === true && range.copy && last.end === range.first)
      runs[runs.length - 1] = { ...last, end: range.end };
    else runs.push(range);
  }
  const segments: SmartSegment[] = [];
  const push = (segment: SmartSegment) => {
    if (segment.end > segment.first) segments.push(segment);
  };
  for (const run of runs) {
    if (!run.copy) {
      push({ kind: "encode", first: run.first, end: run.end });
      continue;
    }
    let at = run.first;
    for (const key of sortedKeys) {
      const start = position.get(key);
      if (key < at || key >= run.end || start === undefined) continue;
      const end = copyEnd({ gop, keys, start, key, limit: run.end });
      if (end === key) continue;
      push({ kind: "encode", first: at, end: key });
      push({ kind: "copy", first: key, end });
      at = end;
    }
    push({ kind: "encode", first: at, end: run.end });
  }
  return segments;
}
