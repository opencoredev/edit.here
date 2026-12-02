import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  allClipsMuted,
  audioNeedsProcessing,
  chooseAudioExport,
  chooseVideoEncoder,
  clampVideoFade,
  clampVideoSpeed,
  clampVideoVolume,
  commitVideoState,
  computeAudioGainAt,
  createHistory,
  createInitialVideoSegments,
  createInitialVideoState,
  cropAspectRatio,
  cropToPixels,
  defaultVideoExportFormat,
  effectiveSegmentMuted,
  effectiveSegmentSpeed,
  effectiveSegmentVolume,
  filmstripTimestamps,
  findCopyStart,
  findSegmentAt,
  firstKeptTime,
  fitCropToAspect,
  flipVideoX,
  formatTimecode,
  frameIndexAt,
  getActiveCrop,
  getExportRanges,
  getKeptRanges,
  getKeptVideoDuration,
  getOutputDuration,
  getRangesDuration,
  getRangesOutputDuration,
  isSingleKeptRange,
  keepVideoTool,
  lastKeptTime,
  mapIntervalToOutput,
  mapIntervalToRanges,
  MAX_VIDEO_FADE,
  MAX_VIDEO_SPEED,
  MAX_VIDEO_VOLUME,
  MIN_SEGMENT_DURATION,
  MIN_SEGMENT_SPAN,
  MIN_VIDEO_SPEED,
  minTrimSpan,
  nextKeptTime,
  nextShuttle,
  normalizeFrameRate,
  nudgeTrimEdge,
  orientedFrameSize,
  outputToSourceTime,
  planVideoExport,
  previousKeptTime,
  resizeCrop,
  resolveVideoExportFormat,
  restoreAllVideoSegments,
  rotateVideoCw,
  SHUTTLE_PAUSED,
  SHUTTLE_SPEEDS,
  shuttleRate,
  snapToFrame,
  snapTrimEdge,
  softClipSample,
  sourceToOutputTime,
  setSegmentMuted,
  setSegmentSpeed,
  setSegmentVolume,
  setVideoCropAspect,
  setVideoExportFormatEverywhere,
  setVideoFade,
  setVideoInPoint,
  setVideoOutPoint,
  setVideoSpeed,
  setVideoTrimBounds,
  setVideoVolume,
  splitVideoAtTime,
  stepFrame,
  targetMuted,
  timeScaleChannel,
  timeScaledFrameCount,
  toggleDeleteVideoSegment,
  toggleTargetMuted,
  toggleVideoCrop,
  trimPreviewTime,
  undoHistory,
  VIDEO_CROP_ASPECTS,
  videoEncodeCandidates,
  videoSegmentsEqual,
  type AudioRange,
  type CropHandle,
  type ExportAudioCodec,
  type ExportVideoCodec,
  type FrameSize,
  type ImageRotation,
  type KeptRange,
  type NormalizedRect,
  type ShuttleKey,
  type ShuttleState,
  type SourceAudio,
  type TrimEdge,
  type VideoCropAspect,
  type VideoDocumentState,
  type VideoExportFormat,
  type VideoSegment,
} from "../../src/index";

// ---------------------------------------------------------------------------
// Generators

/** One editor action on the timeline; times are fractions of the clip's duration. */
type Edit =
  | { readonly kind: "split"; readonly at: number }
  | { readonly kind: "cut"; readonly pick: number }
  | { readonly kind: "in"; readonly at: number }
  | { readonly kind: "out"; readonly at: number }
  | { readonly kind: "speed"; readonly pick: number; readonly value: number }
  | { readonly kind: "volume"; readonly pick: number; readonly value: number }
  | { readonly kind: "mute"; readonly pick: number; readonly value: boolean };

const fraction = fc.double({ min: -0.05, max: 1.05, noNaN: true });
const pick = fc.nat({ max: 50 });

const editArb: fc.Arbitrary<Edit> = fc.oneof(
  fc.record({ kind: fc.constant("split" as const), at: fraction }),
  fc.record({ kind: fc.constant("cut" as const), pick }),
  fc.record({ kind: fc.constant("in" as const), at: fraction }),
  fc.record({ kind: fc.constant("out" as const), at: fraction }),
  fc.record({
    kind: fc.constant("speed" as const),
    pick,
    value: fc.constantFrom(0.25, 0.5, 1, 2, 4),
  }),
  fc.record({ kind: fc.constant("volume" as const), pick, value: fc.constantFrom(0, 0.5, 1, 2) }),
  fc.record({ kind: fc.constant("mute" as const), pick, value: fc.boolean() }),
);

function applyEdits(initial: VideoDocumentState, edits: readonly Edit[]): VideoDocumentState {
  const { duration } = initial;
  let state = initial;
  let next = 0;
  const newId = (): string => "n" + String(++next);
  for (const edit of edits) {
    const target = state.segments[("pick" in edit ? edit.pick : 0) % state.segments.length];
    const id = target?.id ?? "seg-0";
    const segments = state.segments;
    switch (edit.kind) {
      case "split":
        state = {
          ...state,
          segments: splitVideoAtTime({ segments, time: edit.at * duration, newId: newId() }),
        };
        break;
      case "cut":
        state = { ...state, segments: toggleDeleteVideoSegment(segments, id) };
        break;
      case "in":
        state = {
          ...state,
          segments: setVideoInPoint({ segments, time: edit.at * duration, newId: newId() }),
        };
        break;
      case "out":
        state = {
          ...state,
          segments: setVideoOutPoint({ segments, time: edit.at * duration, newId: newId() }),
        };
        break;
      case "speed":
        state = setSegmentSpeed(state, { kind: "segment", id }, edit.value);
        break;
      case "volume":
        state = setSegmentVolume(state, { kind: "segment", id }, edit.value);
        break;
      case "mute":
        state = setSegmentMuted(state, { kind: "segment", id }, edit.value);
        break;
      default: {
        const _exhaustive: never = edit;
        return _exhaustive;
      }
    }
  }
  return state;
}

/** Video documents reachable through the editor's timeline actions. */
const stateArb: fc.Arbitrary<VideoDocumentState> = fc
  .tuple(
    fc.double({ min: 0.2, max: 30, noNaN: true }),
    fc.array(editArb, { maxLength: 10 }),
    fc.record({
      speed: fc.constantFrom(0.5, 1, 2),
      volume: fc.constantFrom(0, 1, 1.5),
      muted: fc.boolean(),
    }),
  )
  .map(([duration, edits, doc]) =>
    applyEdits({ ...createInitialVideoState(duration), ...doc }, edits),
  );

const rotationArb = fc.constantFrom<ImageRotation>(0, 90, 180, 270);
const aspectArb = fc.constantFrom<VideoCropAspect>(...VIDEO_CROP_ASPECTS);
const formatArb = fc.constantFrom<VideoExportFormat>("mp4", "webm");
const fpsArb = fc.constantFrom(1, 12, 23.976, 24, 25, 29.97, 30, 50, 59.94, 60, 120, 240);
const edgeArb = fc.constantFrom<TrimEdge>("in", "out");
const directionArb = fc.constantFrom<-1 | 1>(-1, 1);
const handleArb = fc.constantFrom<CropHandle>("move", "n", "s", "e", "w", "ne", "nw", "se", "sw");
const frameArb: fc.Arbitrary<FrameSize> = fc.record({
  width: fc.integer({ min: 16, max: 4000 }),
  height: fc.integer({ min: 16, max: 4000 }),
});
const unit = fc.double({ min: 0, max: 1, noNaN: true });

/** A normalized rect inside the unit square with edges of at least 0.01. */
const rectArb: fc.Arbitrary<NormalizedRect> = fc
  .tuple(unit, unit, unit, unit)
  .map(([a, b, c, d]) => {
    const width = 0.01 + a * 0.99;
    const height = 0.01 + b * 0.99;
    return { x: c * (1 - width), y: d * (1 - height), width, height };
  });

/** Documents with a reachable timeline plus any transform, crop and audio settings. */
const fullStateArb: fc.Arbitrary<VideoDocumentState> = fc
  .tuple(
    stateArb,
    fc.record({
      crop: rectArb,
      cropEnabled: fc.boolean(),
      cropAspect: aspectArb,
      rotation: rotationArb,
      flipX: fc.boolean(),
      fadeIn: fc.constantFrom(0, 0.5, 2, 9),
      fadeOut: fc.constantFrom(0, 1, 6),
      exportFormat: formatArb,
    }),
  )
  .map(([state, extra]) => ({ ...state, ...extra }));

function subsets<T>(items: readonly T[]): readonly ReadonlySet<T>[] {
  return Array.from(
    { length: 2 ** items.length },
    (_slot, mask) => new Set(items.filter((_item, i) => (mask >> i) & 1)),
  );
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

const isTiling = (segments: readonly VideoSegment[], duration: number): boolean =>
  segments[0]?.start === 0 &&
  segments.at(-1)?.end === duration &&
  segments.every((s, i) => i === 0 || s.start === segments[i - 1]?.end);

const keptAt = (segments: readonly VideoSegment[], t: number): boolean =>
  segments.some((s) => !s.deleted && t >= s.start && t < s.end);

const near = (a: number, b: number, tolerance = 1e-6): boolean => Math.abs(a - b) <= tolerance;

const RUNS = { numRuns: 200 };

/** No clip stores an override equal to the document's value (it would inherit instead). */
const noRedundantOverride = (state: VideoDocumentState): boolean =>
  state.segments.every(
    (s) => s.speed !== state.speed && s.volume !== state.volume && s.muted !== state.muted,
  );

// ---------------------------------------------------------------------------
// operations.ts: video segments

describe("video segments (operations.ts)", () => {
  it("INV-VID-01: a new document is one kept segment tiling [0, max(0, duration)]", () => {
    expect(
      fc.check(
        fc.property(fc.double({ min: -1e6, max: 1e6, noNaN: true }), (duration) => {
          const state = createInitialVideoState(duration);
          const expected = Math.max(0, duration);
          return (
            state.duration === expected &&
            state.segments.length === 1 &&
            isTiling(state.segments, expected) &&
            getKeptVideoDuration(state.segments) === expected &&
            getOutputDuration(state) === expected &&
            getActiveCrop(state) === null
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-VID-02: every edit sequence keeps the segments tiling the clip with unique ids and no sliver", () => {
    expect(
      fc.check(
        fc.property(stateArb, (state) => {
          const { segments } = state;
          return (
            isTiling(segments, state.duration) &&
            segments.every((s) => s.end - s.start >= MIN_SEGMENT_SPAN) &&
            new Set(segments.map((s) => s.id)).size === segments.length
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-VID-03: a split is a no-op exactly when the time is not inside a segment by MIN_SEGMENT_SPAN, else it halves that one segment", () => {
    expect(
      fc.check(
        fc.property(stateArb, fraction, (state, u) => {
          const { segments } = state;
          const time = u * state.duration;
          const next = splitVideoAtTime({ segments, time, newId: "fresh" });
          const splittable = segments.some(
            (s) =>
              time > s.start &&
              time < s.end &&
              time - s.start >= MIN_SEGMENT_SPAN &&
              s.end - time >= MIN_SEGMENT_SPAN,
          );
          if (next === segments) return !splittable;
          const index = segments.findIndex((s) => time > s.start && time < s.end);
          const target = segments[index];
          const left = next[index];
          const right = next[index + 1];
          return (
            splittable &&
            target !== undefined &&
            next.length === segments.length + 1 &&
            JSON.stringify(left) === JSON.stringify({ ...target, end: time }) &&
            JSON.stringify(right) === JSON.stringify({ ...target, id: "fresh", start: time }) &&
            segments.every((s, i) => i === index || next[i < index ? i : i + 1] === s) &&
            near(getKeptVideoDuration(next), getKeptVideoDuration(segments), 1e-9)
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-VID-04: toggleDeleteVideoSegment is an involution that flips only the named segment", () => {
    expect(
      fc.check(
        fc.property(stateArb, pick, (state, p) => {
          const { segments } = state;
          const id = segments[p % segments.length]?.id ?? "";
          const once = toggleDeleteVideoSegment(segments, id);
          const twice = toggleDeleteVideoSegment(once, id);
          return (
            videoSegmentsEqual(twice, segments) &&
            once.every((s, i) => {
              const before = segments[i];
              return (
                before !== undefined &&
                s.start === before.start &&
                s.end === before.end &&
                s.deleted === (s.id === id ? !before.deleted : before.deleted)
              );
            })
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-VID-05: restoreAllVideoSegments is idempotent, keeps every split and override, and keeps the whole clip", () => {
    expect(
      fc.check(
        fc.property(stateArb, (state) => {
          const restored = restoreAllVideoSegments(state.segments);
          return (
            videoSegmentsEqual(restoreAllVideoSegments(restored), restored) &&
            videoSegmentsEqual(
              restored,
              state.segments.map((s) => ({ ...s, deleted: false })),
            ) &&
            near(getKeptVideoDuration(restored), state.duration, 1e-9)
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-VID-06: setVideoTrimBounds ignores argument order, is idempotent and keeps the tiling", () => {
    const bound = fc.oneof(
      fc.double({ min: -5, max: 40, noNaN: true }),
      fc.constantFrom(Number.NaN, Infinity, -Infinity),
    );
    expect(
      fc.check(
        fc.property(stateArb, bound, bound, (state, a, b) => {
          const { segments } = state;
          const once = setVideoTrimBounds({ segments, start: a, end: b, newIds: ["p", "q"] });
          const swapped = setVideoTrimBounds({ segments, start: b, end: a, newIds: ["p", "q"] });
          const twice = setVideoTrimBounds({
            segments: once,
            start: a,
            end: b,
            newIds: ["r", "s"],
          });
          return (
            videoSegmentsEqual(once, swapped) &&
            videoSegmentsEqual(once, twice) &&
            isTiling(once, state.duration)
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-VID-07: getKeptVideoDuration agrees with the merged kept ranges and stays within the clip", () => {
    expect(
      fc.check(
        fc.property(stateArb, (state) => {
          const kept = getKeptVideoDuration(state.segments);
          return (
            near(kept, getRangesDuration(getKeptRanges(state.segments)), 1e-9) &&
            kept >= 0 &&
            kept <= state.duration + 1e-9
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-VID-08: nextKeptTime returns the time itself when kept, else the next kept start, and null only with nothing kept after it", () => {
    expect(
      fc.check(
        fc.property(stateArb, fraction, (state, u) => {
          const { segments } = state;
          const time = u * state.duration;
          const next = nextKeptTime(segments, time);
          const firstLater = segments.find((s) => !s.deleted && s.start > time)?.start ?? null;
          return keptAt(segments, time) ? next === time : next === firstLater;
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-VID-09: findSegmentAt returns the one segment containing a time in [0, duration), and the last one at the end", () => {
    expect(
      fc.check(
        fc.property(stateArb, unit, (state, u) => {
          const { segments } = state;
          const time = u * state.duration;
          const found = findSegmentAt(segments, time);
          const atEnd = findSegmentAt(segments, state.duration);
          const containing = segments.filter((s) => time >= s.start && time < s.end);
          return (
            atEnd === segments.at(-1) &&
            (time >= state.duration
              ? found === segments.at(-1)
              : containing.length === 1 && found === containing[0])
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-VID-10: no video operation mutates its (deep-frozen) input", () => {
    expect(
      fc.check(
        fc.property(fullStateArb, unit, unit, frameArb, (raw, u, v, frame) => {
          const snapshot = JSON.stringify(raw);
          const state = deepFreeze(structuredClone(raw));
          const { segments, duration } = state;
          const id = segments[0]?.id ?? "";
          const target = { kind: "segment", id } as const;
          splitVideoAtTime({ segments, time: u * duration, newId: "x" });
          setVideoTrimBounds({
            segments,
            start: u * duration,
            end: v * duration,
            newIds: ["x", "y"],
          });
          setVideoInPoint({ segments, time: u * duration, newId: "x" });
          setVideoOutPoint({ segments, time: v * duration, newId: "x" });
          toggleDeleteVideoSegment(segments, id);
          restoreAllVideoSegments(segments);
          setSegmentSpeed(state, target, 3);
          setSegmentVolume(state, { kind: "all" }, 0.3);
          toggleTargetMuted(state, { kind: "all" });
          rotateVideoCw(state);
          flipVideoX(state);
          toggleVideoCrop({ state, frame });
          setVideoCropAspect({ state, aspect: "1:1", frame });
          resizeCrop({ rect: state.crop, handle: "se", dx: u, dy: -v, aspect: "free", frame });
          planVideoExport({ state, frame });
          nudgeTrimEdge({
            edge: "in",
            segments,
            trim: { in: firstKeptTime(segments) ?? 0, out: lastKeptTime(segments) ?? duration },
            duration,
            fps: 30,
            direction: 1,
            seconds: false,
          });
          return JSON.stringify(state) === snapshot;
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  // [0,1] + [1,10], bounds 0..1.02: the split at 1.02 is ignored (0.02 from the boundary at 1),
  // and [1,10] does not start at or after 1.02, so the whole 9 s tail stays kept.
  it.fails("CEX-VID-01: setVideoTrimBounds keeps no media more than MIN_SEGMENT_DURATION outside the bounds", () => {
    const pinned = splitVideoAtTime({
      segments: createInitialVideoSegments({ duration: 10 }),
      time: 1,
      newId: "b",
    });
    const segmentsArb = fc.oneof(
      stateArb.map((state) => state.segments),
      fc.constant(pinned),
    );
    fc.assert(
      fc.property(segmentsArb, unit, unit, (segments, u, v) => {
        const duration = segments.at(-1)?.end ?? 0;
        const [start, end] = u <= v ? [u * duration, v * duration] : [v * duration, u * duration];
        const trimmed = setVideoTrimBounds({ segments, start, end, newIds: ["p", "q"] });
        const slack = MIN_SEGMENT_DURATION + 1e-9;
        expect(
          trimmed === segments ||
            ((firstKeptTime(trimmed) ?? duration) >= start - slack &&
              (lastKeptTime(trimmed) ?? 0) <= end + slack),
        ).toBe(true);
      }),
      { numRuns: 300, examples: [[pinned, 0, 0.102]] },
    );
  });
});

// ---------------------------------------------------------------------------
// timeline.ts

describe("video timeline (timeline.ts)", () => {
  it("INV-TL-01: getKeptRanges are ordered, never touch, lie on kept media and sum to the kept duration", () => {
    expect(
      fc.check(
        fc.property(stateArb, (state) => {
          const { segments } = state;
          const ranges = getKeptRanges(segments);
          return (
            ranges.every((r, i) => {
              const previous = ranges[i - 1];
              const mid = (r.start + r.end) / 2;
              return (
                r.end > r.start &&
                (previous === undefined || r.start - previous.end > 1e-6) &&
                keptAt(segments, r.start) &&
                keptAt(segments, mid) &&
                !keptAt(segments, r.end)
              );
            }) &&
            near(getRangesDuration(ranges), getKeptVideoDuration(segments), 1e-9) &&
            isSingleKeptRange(segments) === (ranges.length === 1)
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-TL-02: getExportRanges split the kept ranges only where speed, volume or mute change, and add up to getOutputDuration", () => {
    expect(
      fc.check(
        fc.property(stateArb, (state) => {
          const exportRanges = getExportRanges(state);
          const merged: KeptRange[] = [];
          for (const r of exportRanges) {
            const last = merged.at(-1);
            if (last !== undefined && r.start - last.end <= 1e-6) {
              merged[merged.length - 1] = { start: last.start, end: r.end };
            } else {
              merged.push({ start: r.start, end: r.end });
            }
          }
          const kept = getKeptRanges(state.segments);
          const neighboursDiffer = exportRanges.every((r, i) => {
            const previous = exportRanges[i - 1];
            return (
              previous === undefined ||
              r.start - previous.end > 1e-6 ||
              previous.speed !== r.speed ||
              previous.volume !== r.volume ||
              previous.muted !== r.muted
            );
          });
          return (
            JSON.stringify(merged) === JSON.stringify(kept) &&
            neighboursDiffer &&
            near(getRangesOutputDuration(exportRanges), getOutputDuration(state), 1e-9)
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-TL-03: sourceToOutputTime and outputToSourceTime are inverse on kept media at every speed", () => {
    expect(
      fc.check(
        fc.property(
          stateArb,
          unit,
          fc.double({ min: 0, max: 0.999, noNaN: true }),
          (state, v, u) => {
            const ranges = getExportRanges(state);
            const total = getRangesOutputDuration(ranges);
            const range = ranges[Math.floor(v * ranges.length) % Math.max(1, ranges.length)];
            if (range === undefined) return outputToSourceTime(ranges, v) === null;
            const source = range.start + u * (range.end - range.start);
            const output = sourceToOutputTime(ranges, source);
            const back = output === null ? null : outputToSourceTime(ranges, output);
            const target = v * total;
            const source2 = outputToSourceTime(ranges, target);
            const output2 = source2 === null ? null : sourceToOutputTime(ranges, source2);
            return back !== null && near(back, source) && output2 !== null && near(output2, target);
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-TL-04: sourceToOutputTime is monotone on kept media and null exactly on cut media", () => {
    expect(
      fc.check(
        fc.property(stateArb, unit, unit, (state, a, b) => {
          const { segments } = state;
          const ranges = getExportRanges(state);
          const [t1, t2] = [a * state.duration, b * state.duration].toSorted((x, y) => x - y) as [
            number,
            number,
          ];
          const o1 = sourceToOutputTime(ranges, t1);
          const o2 = sourceToOutputTime(ranges, t2);
          const nearEdge = (t: number): boolean =>
            ranges.some((r) => Math.abs(r.start - t) < 1e-5 || Math.abs(r.end - t) < 1e-5);
          const nullMatchesCut = (t: number, o: number | null): boolean =>
            nearEdge(t) || (o !== null) === keptAt(segments, t);
          return (
            nullMatchesCut(t1, o1) &&
            nullMatchesCut(t2, o2) &&
            (o1 === null || o2 === null || o1 <= o2 + 1e-9)
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-TL-05: mapIntervalToRanges places ordered pieces inside the interval and their range, at sourceToOutputTime, covering exactly the kept overlap", () => {
    expect(
      fc.check(
        fc.property(
          stateArb,
          fc.double({ min: -1, max: 31, noNaN: true }),
          fc.double({ min: 0, max: 10, noNaN: true }),
          (state, start, duration) => {
            const ranges = getExportRanges(state);
            const pieces = mapIntervalToRanges({ ranges, start, duration });
            const end = start + duration;
            const overlap = ranges.reduce(
              (sum, r) => sum + Math.max(0, Math.min(r.end, end) - Math.max(r.start, start)),
              0,
            );
            const covered = pieces.reduce((sum, p) => sum + (p.sourceEnd - p.sourceStart), 0);
            const plain = mapIntervalToOutput({ ranges, start, duration });
            return (
              pieces.every((p, i) => {
                const output = sourceToOutputTime(ranges, p.sourceStart);
                const previous = pieces[i - 1];
                return (
                  p.sourceStart >= start &&
                  p.sourceEnd <= end &&
                  p.sourceStart >= p.range.start &&
                  p.sourceEnd <= p.range.end &&
                  (previous === undefined || previous.sourceEnd <= p.sourceStart) &&
                  output !== null &&
                  near(output, p.outputStart)
                );
              }) &&
              Math.abs(covered - overlap) <= 2e-6 * (ranges.length + 1) &&
              JSON.stringify(plain) ===
                JSON.stringify(
                  pieces.map((p) => ({
                    sourceStart: p.sourceStart,
                    sourceEnd: p.sourceEnd,
                    outputStart: p.outputStart,
                  })),
                )
            );
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-TL-06: previousKeptTime is a kept time at or before the time, null only when nothing is kept up to it", () => {
    expect(
      fc.check(
        fc.property(stateArb, fraction, (state, u) => {
          const { segments } = state;
          const time = u * state.duration;
          const previous = previousKeptTime(segments, time);
          const anyBefore = segments.some((s) => !s.deleted && s.start <= time);
          return previous === null
            ? !anyBefore
            : previous <= time &&
                keptAt(segments, previous) &&
                (!keptAt(segments, time) || previous === time);
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-TL-07: committing the same in or out point twice changes nothing the second time", () => {
    expect(
      fc.check(
        fc.property(stateArb, fraction, edgeArb, (state, u, edge) => {
          const commit = edge === "in" ? setVideoInPoint : setVideoOutPoint;
          const time = u * state.duration;
          const once = commit({ segments: state.segments, time, newId: "a" });
          const twice = commit({ segments: once, time, newId: "b" });
          return videoSegmentsEqual(once, twice);
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-TL-08: an in (out) point restores media between it and the previous in (out) point and leaves cuts on the far side alone", () => {
    expect(
      fc.check(
        fc.property(stateArb, unit, edgeArb, (state, u, edge) => {
          const { segments, duration } = state;
          const time = u * duration;
          const isIn = edge === "in";
          const previous = isIn
            ? (firstKeptTime(segments) ?? duration)
            : (lastKeptTime(segments) ?? 0);
          const next = (isIn ? setVideoInPoint : setVideoOutPoint)({
            segments,
            time,
            newId: "z",
          });
          const probes = [...segments, ...next].map((s) => (s.start + s.end) / 2);
          return probes.every((x) => {
            const inward = isIn ? x > time + 1e-6 : x < time - 1e-6;
            if (!inward || next === segments) return true;
            const restoredZone = isIn ? x < previous - 1e-6 : x > previous + 1e-6;
            const farSide = isIn ? x > previous + 1e-6 : x < previous - 1e-6;
            if (restoredZone) return keptAt(next, x);
            if (farSide) return keptAt(next, x) === keptAt(segments, x);
            return true;
          });
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-TL-09: snapTrimEdge lands on a frame inside the clip, at least minTrimSpan from the other handle, never in the ignored zone by an end", () => {
    expect(
      fc.check(
        fc.property(
          fc.double({ min: 0.1, max: 30, noNaN: true }),
          fpsArb,
          unit,
          unit,
          fc.double({ min: -0.2, max: 1.2, noNaN: true }),
          fc.constantFrom<-1 | 0 | 1>(-1, 0, 1),
          edgeArb,
          (duration, fps, a, b, u, toward, edge) => {
            const gap = minTrimSpan(fps);
            const trim = { in: Math.min(a, b) * duration, out: Math.max(a, b) * duration };
            if (trim.out - trim.in < gap) return true;
            const t = snapTrimEdge({ edge, time: u * duration, trim, duration, fps, toward });
            const onGrid = near(t * fps, Math.round(t * fps));
            if (t === (edge === "in" ? trim.in : trim.out)) return true;
            return edge === "in"
              ? t >= 0 && t <= trim.out - gap + 1e-6 && onGrid && (t <= 1e-6 || t >= gap - 1e-6)
              : t <= duration &&
                  t >= trim.in + gap - 1e-6 &&
                  (near(t, duration) || (onGrid && t <= duration - gap + 1e-6));
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-TL-10: nudgeTrimEdge moves strictly in its direction or not at all, and returns where the commit actually lands", () => {
    expect(
      fc.check(
        fc.property(
          stateArb,
          fpsArb,
          edgeArb,
          directionArb,
          fc.boolean(),
          (state, fps, edge, direction, seconds) => {
            const { segments, duration } = state;
            const first = firstKeptTime(segments);
            const last = lastKeptTime(segments);
            if (first === null || last === null) return true;
            const trim = { in: first, out: last };
            const current = edge === "in" ? first : last;
            const moved = nudgeTrimEdge({
              edge,
              segments,
              trim,
              duration,
              fps,
              direction,
              seconds,
            });
            if (moved === current) return true;
            const next = (edge === "in" ? setVideoInPoint : setVideoOutPoint)({
              segments,
              time: moved,
              newId: "z",
            });
            const landed = edge === "in" ? firstKeptTime(next) : lastKeptTime(next);
            return (
              (moved - current) * direction > 0 &&
              moved >= 0 &&
              moved <= duration &&
              landed !== null &&
              near(landed, moved)
            );
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-TL-11: trimPreviewTime lies inside the first (in) or last (out) kept segment, 0 when nothing is kept", () => {
    expect(
      fc.check(
        fc.property(stateArb, fpsArb, edgeArb, (state, fps, edge) => {
          const { segments, duration } = state;
          const kept = segments.filter((s) => !s.deleted);
          const segment = edge === "in" ? kept[0] : kept.at(-1);
          const t = trimPreviewTime({ edge, segments, fps, duration });
          return segment === undefined ? t === 0 : t >= segment.start && t < segment.end;
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-TL-12: minTrimSpan is the fewest whole frames that reach MIN_SEGMENT_DURATION", () => {
    expect(
      fc.check(
        fc.property(fc.double({ min: 1, max: 240, noNaN: true }), (fps) => {
          const span = minTrimSpan(fps);
          const frames = Math.round(span * fps);
          return (
            frames >= 1 &&
            near(span * fps, frames) &&
            span >= MIN_SEGMENT_SPAN &&
            (frames === 1 || (frames - 1) / fps < MIN_SEGMENT_DURATION)
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-TL-13: videoSegmentsEqual holds on copies, is symmetric and notices any one-field change", () => {
    const change = fc.constantFrom("id", "start", "end", "deleted", "volume", "muted", "speed");
    expect(
      fc.check(
        fc.property(stateArb, pick, change, (state, p, field) => {
          const segments = state.segments;
          const copy = structuredClone(segments);
          const index = p % segments.length;
          const s = segments[index];
          if (s === undefined) return false;
          const changed: VideoSegment =
            field === "id"
              ? { ...s, id: s.id + "'" }
              : field === "start"
                ? { ...s, start: s.start + 1e-3 }
                : field === "end"
                  ? { ...s, end: s.end + 1e-3 }
                  : field === "deleted"
                    ? { ...s, deleted: !s.deleted }
                    : field === "volume"
                      ? { ...s, volume: (s.volume ?? 1) + 0.1 }
                      : field === "muted"
                        ? { ...s, muted: !(s.muted ?? false) }
                        : { ...s, speed: (s.speed ?? 1) + 0.25 };
          const other = segments.map((x, i) => (i === index ? changed : x));
          return (
            videoSegmentsEqual(segments, copy) &&
            videoSegmentsEqual(copy, segments) &&
            !videoSegmentsEqual(segments, other) &&
            !videoSegmentsEqual(other, segments) &&
            !videoSegmentsEqual(segments, segments.slice(1))
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  // [0,5] + [5,10]; in point one frame (30 fps) before the split: the split is ignored and
  // [0,5] ends after the in point, so nothing is cut (the editor says "already here").
  // Mirror: an out point one frame after the split keeps all of [5,10].
  it("INV-TL-14: setVideoInPoint/setVideoOutPoint keep no media more than MIN_SEGMENT_DURATION beyond the point", () => {
    const pinned = splitVideoAtTime({
      segments: createInitialVideoSegments({ duration: 10 }),
      time: 5,
      newId: "b",
    });
    const segmentsArb = fc.oneof(
      stateArb.map((state) => state.segments),
      fc.constant(pinned),
    );
    const run = fc.check(
      fc.property(segmentsArb, unit, edgeArb, (segments, u, edge) => {
        const duration = segments.at(-1)?.end ?? 0;
        const time = u * duration;
        const slack = MIN_SEGMENT_DURATION + 1e-9;
        const next = (edge === "in" ? setVideoInPoint : setVideoOutPoint)({
          segments,
          time,
          newId: "x",
        });
        const atFarEnd =
          edge === "in" ? duration - time < MIN_SEGMENT_SPAN : time < MIN_SEGMENT_SPAN;
        if (atFarEnd) return next === segments;
        return edge === "in"
          ? (firstKeptTime(next) ?? duration) >= time - slack
          : (lastKeptTime(next) ?? 0) <= time + slack;
      }),
      {
        numRuns: 400,
        examples: [
          [pinned, 149 / 300, "in"],
          [pinned, 151 / 300, "out"],
        ],
      },
    );
    expect(run.counterexample).toBeNull();
    const cutIn = setVideoInPoint({ segments: pinned, time: 149 / 30, newId: "x" });
    const cutOut = setVideoOutPoint({ segments: pinned, time: 151 / 30, newId: "x" });
    expect(firstKeptTime(cutIn)).toBeGreaterThanOrEqual(149 / 30 - MIN_SEGMENT_DURATION);
    expect(lastKeptTime(cutOut)).toBeLessThanOrEqual(151 / 30 + MIN_SEGMENT_DURATION);
  });
});

// ---------------------------------------------------------------------------
// adjust.ts

describe("video adjustments (adjust.ts)", () => {
  /** No fade, or one long enough that dividing by it stays clear of subnormal noise. */
  const fadeArb = fc.oneof(fc.constant(0), fc.double({ min: 1e-3, max: 6, noNaN: true }));

  it("INV-ADJ-01: speed, volume and fade clamps are total, land in range, are idempotent and leave in-range values alone", () => {
    const anyNumber = fc.oneof(
      fc.double(),
      fc.double({ min: -1, max: 6, noNaN: true }),
      fc.constantFrom(0, -0, Number.NaN, Infinity, -Infinity),
    );
    const clamps = [
      { f: clampVideoSpeed, lo: MIN_VIDEO_SPEED, hi: MAX_VIDEO_SPEED },
      { f: clampVideoVolume, lo: 0, hi: MAX_VIDEO_VOLUME },
      { f: clampVideoFade, lo: 0, hi: MAX_VIDEO_FADE },
    ];
    expect(
      fc.check(
        fc.property(anyNumber, (x) =>
          clamps.every(({ f, lo, hi }) => {
            const y = f(x);
            return (
              Number.isFinite(y) &&
              y >= lo &&
              y <= hi &&
              f(y) === y &&
              (!(x >= lo && x <= hi) || y === x)
            );
          }),
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-ADJ-02: document speed, volume and fade setters store the clamped value and return the same state when it would not change", () => {
    expect(
      fc.check(
        fc.property(stateArb, fc.double({ min: -1, max: 6 }), edgeArb, (state, value, edge) => {
          const speed = setVideoSpeed(state, value);
          const volume = setVideoVolume(state, value);
          const fade = setVideoFade(state, edge, value);
          const fadeField = edge === "in" ? "fadeIn" : "fadeOut";
          return (
            speed.speed === clampVideoSpeed(value) &&
            (speed === state) === (state.speed === clampVideoSpeed(value)) &&
            setVideoSpeed(speed, value) === speed &&
            volume.volume === clampVideoVolume(value) &&
            (volume === state) === (state.volume === clampVideoVolume(value)) &&
            fade[fadeField] === clampVideoFade(value) &&
            setVideoFade(fade, edge, value) === fade
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-ADJ-03: four clockwise turns restore rotation and crop (and the aspect, except 4:5 which has no turned preset)", () => {
    expect(
      fc.check(
        fc.property(
          rectArb,
          rotationArb,
          fc.boolean(),
          aspectArb,
          (crop, rotation, flipX, cropAspect) => {
            const state = { ...createInitialVideoState(5), crop, rotation, flipX, cropAspect };
            const turned = rotateVideoCw(state);
            const four = rotateVideoCw(rotateVideoCw(rotateVideoCw(turned)));
            const inside =
              turned.crop.x >= -1e-12 &&
              turned.crop.y >= -1e-12 &&
              turned.crop.x + turned.crop.width <= 1 + 1e-12 &&
              turned.crop.y + turned.crop.height <= 1 + 1e-12;
            return (
              inside &&
              turned.rotation !== rotation &&
              four.rotation === rotation &&
              four.flipX === flipX &&
              four.cropAspect === (cropAspect === "4:5" ? "free" : cropAspect) &&
              (["x", "y", "width", "height"] as const).every((k) =>
                near(four.crop[k], crop[k], 1e-12),
              )
            );
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-ADJ-04: flipping is an involution and turns a clockwise turn into its inverse (flip, turn, flip, turn is the identity)", () => {
    expect(
      fc.check(
        fc.property(rectArb, rotationArb, fc.boolean(), (crop, rotation, flipX) => {
          const state = { ...createInitialVideoState(5), crop, rotation, flipX };
          const twice = flipVideoX(flipVideoX(state));
          const conj = rotateVideoCw(flipVideoX(rotateVideoCw(flipVideoX(state))));
          return [twice, conj].every(
            (s) =>
              s.rotation === rotation &&
              s.flipX === flipX &&
              (["x", "y", "width", "height"] as const).every((k) =>
                near(s.crop[k], crop[k], 1e-12),
              ),
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-ADJ-05: a per-clip edit sets that clip's effective value, leaves every other clip as it sounded, and never stores an override equal to the document", () => {
    expect(
      fc.check(
        fc.property(
          stateArb,
          pick,
          fc.double({ min: -1, max: 6 }),
          fc.boolean(),
          (state, p, value, muted) => {
            const id = state.segments[p % state.segments.length]?.id ?? "";
            const target = { kind: "segment", id } as const;
            const speed = setSegmentSpeed(state, target, value);
            const volume = setSegmentVolume(state, target, value);
            const mute = setSegmentMuted(state, target, muted);
            const others = (next: VideoDocumentState): boolean =>
              next.segments.every((s, i) => {
                const before = state.segments[i];
                return (
                  before !== undefined &&
                  (s.id === id ||
                    (effectiveSegmentSpeed(s, next) === effectiveSegmentSpeed(before, state) &&
                      effectiveSegmentVolume(s, next) === effectiveSegmentVolume(before, state) &&
                      effectiveSegmentMuted(s, next) === effectiveSegmentMuted(before, state)))
                );
              });
            const targetOf = (next: VideoDocumentState): VideoSegment | undefined =>
              next.segments.find((s) => s.id === id);
            const sp = targetOf(speed);
            const vo = targetOf(volume);
            const mu = targetOf(mute);
            return (
              sp !== undefined &&
              vo !== undefined &&
              mu !== undefined &&
              effectiveSegmentSpeed(sp, speed) === clampVideoSpeed(value) &&
              effectiveSegmentVolume(vo, volume) === clampVideoVolume(value) &&
              effectiveSegmentMuted(mu, mute) === muted &&
              [speed, volume, mute].every((next) => others(next) && noRedundantOverride(next))
            );
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-ADJ-06: an All edit gives every clip the value and clears only that field's overrides", () => {
    expect(
      fc.check(
        fc.property(
          stateArb,
          fc.double({ min: -1, max: 6 }),
          fc.boolean(),
          (state, value, muted) => {
            const all = { kind: "all" } as const;
            const speed = setSegmentSpeed(state, all, value);
            const volume = setSegmentVolume(state, all, value);
            const mute = setSegmentMuted(state, all, muted);
            return (
              speed.segments.every(
                (s, i) =>
                  s.speed === undefined &&
                  effectiveSegmentSpeed(s, speed) === clampVideoSpeed(value) &&
                  s.volume === state.segments[i]?.volume &&
                  s.muted === state.segments[i]?.muted,
              ) &&
              volume.segments.every(
                (s, i) =>
                  s.volume === undefined &&
                  effectiveSegmentVolume(s, volume) === clampVideoVolume(value) &&
                  s.speed === state.segments[i]?.speed,
              ) &&
              mute.segments.every(
                (s) => s.muted === undefined && effectiveSegmentMuted(s, mute) === muted,
              )
            );
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-ADJ-07: the mute button always flips what its target reads as", () => {
    expect(
      fc.check(
        fc.property(stateArb, pick, fc.boolean(), (state, p, wholeVideo) => {
          const id = state.segments[p % state.segments.length]?.id ?? "";
          const target = wholeVideo
            ? ({ kind: "all" } as const)
            : ({ kind: "segment", id } as const);
          const next = toggleTargetMuted(state, target);
          return (
            targetMuted(next, target) === !targetMuted(state, target) &&
            (!wholeVideo || allClipsMuted(next) === !allClipsMuted(state))
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-ADJ-08: the audio gain is total, within [0, volume], 0 when muted, and mirrors when the fades swap and time runs backward", () => {
    expect(
      fc.check(
        fc.property(
          fc.double(),
          fc.double(),
          fc.double(),
          fc.double(),
          fc.double(),
          fc.double({ min: 0, max: 1, noNaN: true }),
          fc.double({ min: 1e-3, max: 30, noNaN: true }),
          fadeArb,
          fadeArb,
          (t, d, volume, fadeIn, fadeOut, u, duration, a, b) => {
            const wild = computeAudioGainAt({
              outputTime: t,
              outputDuration: d,
              volume,
              muted: false,
              fadeIn,
              fadeOut,
            });
            const muted = computeAudioGainAt({
              outputTime: t,
              outputDuration: d,
              volume,
              muted: true,
              fadeIn,
              fadeOut,
            });
            const at = (time: number, fadeA: number, fadeB: number): number =>
              computeAudioGainAt({
                outputTime: time,
                outputDuration: duration,
                volume: 1.5,
                muted: false,
                fadeIn: fadeA,
                fadeOut: fadeB,
              });
            return (
              Number.isFinite(wild) &&
              wild >= 0 &&
              wild <= clampVideoVolume(volume) &&
              muted === 0 &&
              near(at(u * duration, a, b), at(duration - u * duration, b, a), 1e-9)
            );
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-ADJ-09: softClipSample is odd, monotone, the identity up to the 0.9 knee, and never leaves [-1, 1]", () => {
    expect(
      fc.check(
        fc.property(
          fc.double({ min: -1e6, max: 1e6, noNaN: true }),
          fc.double({ min: -1e6, max: 1e6, noNaN: true }),
          (a, b) => {
            const [lo, hi] = a <= b ? [a, b] : [b, a];
            const y = softClipSample(a);
            return (
              Math.abs(y) <= 1 &&
              softClipSample(-a) === -y &&
              softClipSample(lo) <= softClipSample(hi) &&
              (Math.abs(a) > 0.9 || y === a)
            );
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-ADJ-10: timeScaleChannel has timeScaledFrameCount samples, all within the input's range, and copies at 1x", () => {
    expect(
      fc.check(
        fc.property(
          fc.array(fc.float({ min: -1, max: 1, noNaN: true }), { maxLength: 200 }),
          fc.oneof(fc.double({ min: -1, max: 8 }), fc.constantFrom(Number.NaN, Infinity)),
          (samples, speed) => {
            const input = Float32Array.from(samples);
            const out = timeScaleChannel(input, speed);
            const lo = Math.min(...samples);
            const hi = Math.max(...samples);
            return (
              out.length === timeScaledFrameCount(input.length, speed) &&
              out.every((v) => v >= lo - 1e-6 && v <= hi + 1e-6) &&
              timeScaleChannel(input, 1).every((v, i) => v === input[i])
            );
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-ADJ-11: the output duration lies between the kept duration at the fastest and the slowest speed", () => {
    expect(
      fc.check(
        fc.property(stateArb, (state) => {
          const kept = getKeptVideoDuration(state.segments);
          const output = getOutputDuration(state);
          return output >= kept / MAX_VIDEO_SPEED - 1e-9 && output <= kept / MIN_VIDEO_SPEED + 1e-9;
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-ADJ-12: a tool switch is never an undo step, an edit is exactly one, and undo keeps the open tool", () => {
    const toolArb = fc.constantFrom<VideoDocumentState["tool"]>(
      "none",
      "trim",
      "crop",
      "speed",
      "audio",
    );
    expect(
      fc.check(
        fc.property(stateArb, toolArb, toolArb, (state, tool, otherTool) => {
          const history = createHistory({ ...state, tool });
          const toolOnly = commitVideoState(history, { ...history.present, tool: otherTool });
          const edited = commitVideoState(history, {
            ...history.present,
            tool: otherTool,
            flipX: !state.flipX,
          });
          const undone = keepVideoTool(edited, undoHistory(edited));
          return (
            toolOnly.past.length === 0 &&
            toolOnly.present.tool === otherTool &&
            edited.past.length === 1 &&
            undone.present.flipX === state.flipX &&
            undone.present.tool === otherTool
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-ADJ-13: setVideoExportFormatEverywhere sets the format on every step, drops exactly the steps that became no-ops, and is idempotent", () => {
    const stepArb = fc.record({ format: formatArb, speed: fc.constantFrom(1, 2) });
    expect(
      fc.check(
        fc.property(
          fc.array(stepArb, { maxLength: 6 }),
          stepArb,
          fc.array(stepArb, { maxLength: 6 }),
          formatArb,
          (past, present, future, format) => {
            const base = createInitialVideoState(5);
            const make = (s: { format: VideoExportFormat; speed: number }): VideoDocumentState => ({
              ...base,
              exportFormat: s.format,
              speed: s.speed,
            });
            const history = {
              past: past.map(make),
              present: make(present),
              future: future.map(make),
            };
            const next = setVideoExportFormatEverywhere(history, format);
            const again = setVideoExportFormatEverywhere(next, format);
            const steps = [...next.past, next.present, ...next.future];
            const speeds = [...past, present, ...future].map((s) => s.speed);
            const collapsed = speeds.filter((s, i) => i === 0 || s !== speeds[i - 1]);
            return (
              steps.every((s) => s.exportFormat === format) &&
              JSON.stringify(steps.map((s) => s.speed)) === JSON.stringify(collapsed) &&
              again.past.length === next.past.length &&
              again.future.length === next.future.length
            );
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// crop.ts

describe("video crop (crop.ts)", () => {
  it("INV-VCROP-01: fitCropToAspect gives the largest in-frame rect of the exact preset ratio, is idempotent, and leaves free alone", () => {
    expect(
      fc.check(
        fc.property(rectArb, aspectArb, frameArb, (rect, aspect, frame) => {
          const fit = fitCropToAspect({ rect, aspect, frame });
          const ratio = cropAspectRatio(aspect);
          if (ratio === null) return fit === rect;
          const w = fit.width * frame.width;
          const h = fit.height * frame.height;
          const again = fitCropToAspect({ rect: fit, aspect, frame });
          return (
            fit.x >= -1e-12 &&
            fit.y >= -1e-12 &&
            fit.x + fit.width <= 1 + 1e-12 &&
            fit.y + fit.height <= 1 + 1e-12 &&
            near(w / h, ratio, 1e-9) &&
            (near(fit.width, 1, 1e-12) || near(fit.height, 1, 1e-12)) &&
            (["x", "y", "width", "height"] as const).every((k) => near(again[k], fit[k], 1e-12))
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-VCROP-02: dragging a crop at least the drag minimum keeps it in the frame, keeps a preset's ratio, never below the minimum, and a move keeps its size", () => {
    expect(
      fc.check(
        fc.property(
          frameArb,
          unit,
          unit,
          unit,
          unit,
          handleArb,
          fc.double({ min: -2, max: 2, noNaN: true }),
          fc.double({ min: -2, max: 2, noNaN: true }),
          aspectArb,
          (frame, a, b, c, d, handle, dx, dy, aspect) => {
            const minEdge = Math.max(8, Math.min(frame.width, frame.height) * 0.04);
            const width = minEdge / frame.width + a * (1 - minEdge / frame.width);
            const height = minEdge / frame.height + b * (1 - minEdge / frame.height);
            const free = { x: c * (1 - width), y: d * (1 - height), width, height };
            const rect = aspect === "free" ? free : fitCropToAspect({ rect: free, aspect, frame });
            const r = resizeCrop({ rect, handle, dx, dy, aspect, frame });
            const ratio = cropAspectRatio(aspect);
            return (
              r.x >= -1e-9 &&
              r.y >= -1e-9 &&
              r.x + r.width <= 1 + 1e-9 &&
              r.y + r.height <= 1 + 1e-9 &&
              r.width * frame.width >= Math.min(minEdge, rect.width * frame.width) - 1e-6 &&
              (ratio === null ||
                handle === "move" ||
                near((r.width * frame.width) / (r.height * frame.height), ratio)) &&
              (handle !== "move" ||
                (near(r.width, rect.width, 1e-12) && near(r.height, rect.height, 1e-12)))
            );
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-VCROP-03: cropToPixels gives even integers inside the frame and at least 2x2 for any rect, NaN and Infinity included", () => {
    expect(
      fc.check(
        fc.property(
          fc.record({ x: fc.double(), y: fc.double(), width: fc.double(), height: fc.double() }),
          fc.integer({ min: 2, max: 8000 }),
          fc.integer({ min: 2, max: 8000 }),
          (rect, width, height) => {
            const p = cropToPixels({ rect, frame: { width, height } });
            return (
              [p.left, p.top, p.width, p.height].every((v) => Number.isInteger(v) && v % 2 === 0) &&
              p.left >= 0 &&
              p.top >= 0 &&
              p.width >= 2 &&
              p.height >= 2 &&
              p.left + p.width <= width &&
              p.top + p.height <= height
            );
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-VCROP-04: toggling crop flips cropEnabled and keeps a non-full crop; picking an aspect enables crop at that exact ratio", () => {
    expect(
      fc.check(
        fc.property(fullStateArb, frameArb, aspectArb, (state, frame, aspect) => {
          const toggled = toggleVideoCrop({ state, frame });
          const fitted = setVideoCropAspect({ state, aspect, frame });
          const ratio = cropAspectRatio(aspect);
          const fullBefore = state.crop.width === 1 && state.crop.height === 1;
          return (
            toggled.cropEnabled === !state.cropEnabled &&
            (fullBefore || toggled.crop === state.crop) &&
            (toggled.cropEnabled || getActiveCrop(toggled) === null) &&
            fitted.cropEnabled &&
            fitted.cropAspect === aspect &&
            (ratio === null ||
              near((fitted.crop.width * frame.width) / (fitted.crop.height * frame.height), ratio))
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  // A 0.01 x 0.01 crop (the smallest a saved session restores, via clampNormalizedRect) on a
  // 1920x1080 frame is 19.2 px wide, under the 43.2 px drag minimum; a zero-distance drag of
  // the sw handle clamps left into [0, right - min] = [0, -24] and lands at x = -0.0125.
  it.fails("CEX-VCROP-01: resizeCrop keeps the crop inside the frame, even for a zero-distance drag", () => {
    const delta = fc.double({ min: -1, max: 1, noNaN: true });
    fc.assert(
      fc.property(rectArb, handleArb, delta, delta, frameArb, (rect, handle, dx, dy, frame) => {
        const r = resizeCrop({ rect, handle, dx, dy, aspect: "free", frame });
        expect(
          r.x >= -1e-9 && r.y >= -1e-9 && r.x + r.width <= 1 + 1e-9 && r.y + r.height <= 1 + 1e-9,
        ).toBe(true);
      }),
      {
        numRuns: 300,
        examples: [
          [{ x: 0, y: 0, width: 0.01, height: 0.01 }, "sw", 0, 0, { width: 1920, height: 1080 }],
        ],
      },
    );
  });
});

// ---------------------------------------------------------------------------
// playback.ts

describe("video playback (playback.ts)", () => {
  it("INV-PLAY-01: K always pauses; J/L play in their direction, speed up through the shuttle speeds on repeat, and reset to 1x when reversing", () => {
    const states: ShuttleState[] = [
      SHUTTLE_PAUSED,
      ...SHUTTLE_SPEEDS.flatMap((speed) =>
        (["forward", "backward"] as const).map((direction) => ({
          kind: "playing" as const,
          direction,
          speed,
        })),
      ),
    ];
    const keys: ShuttleKey[] = ["j", "k", "l"];
    const results = states.flatMap((state) =>
      keys.map((key) => {
        const next = nextShuttle(state, key);
        const rate = shuttleRate(next);
        const before = shuttleRate(state);
        if (key === "k") return next.kind === "paused" && rate === 0;
        const sign = key === "l" ? 1 : -1;
        const sameWay = Math.sign(before) === sign;
        return (
          Math.sign(rate) === sign &&
          (sameWay ? Math.abs(rate) === Math.min(8, Math.abs(before) * 2) : Math.abs(rate) === 1)
        );
      }),
    );
    expect(results.every(Boolean)).toBe(true);
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom<ShuttleKey>("j", "k", "l"), { maxLength: 30 }),
        (presses) => {
          let state = SHUTTLE_PAUSED;
          let direction = 0;
          let speed = 0;
          for (const key of presses) {
            state = nextShuttle(state, key);
            const sign = key === "k" ? 0 : key === "l" ? 1 : -1;
            speed = sign === 0 ? 0 : sign === direction ? Math.min(8, speed * 2) : 1;
            direction = sign;
            expect({ presses, rate: shuttleRate(state) }).toEqual({
              presses,
              rate: direction * speed,
            });
            expect(state.kind === "paused" || SHUTTLE_SPEEDS.includes(state.speed)).toBe(true);
          }
        },
      ),
      RUNS,
    );
  });

  it("INV-PLAY-02: normalizeFrameRate is total, lands in [1, 240], is idempotent and keeps valid rates", () => {
    expect(
      fc.check(
        fc.property(
          fc.oneof(fc.double(), fc.double({ min: 0, max: 300 }), fc.constantFrom(null, undefined)),
          (rate) => {
            const fps = normalizeFrameRate(rate);
            const valid = typeof rate === "number" && rate >= 1 && rate <= 240;
            return (
              fps >= 1 && fps <= 240 && normalizeFrameRate(fps) === fps && (!valid || fps === rate)
            );
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-PLAY-03: snapToFrame is idempotent, monotone, and moves a time back by less than one frame", () => {
    expect(
      fc.check(
        fc.property(
          fc.double({ min: 0, max: 1e5, noNaN: true }),
          fc.double({ min: 0, max: 1e5, noNaN: true }),
          fpsArb,
          (a, b, fps) => {
            const snapped = snapToFrame(a, fps);
            const [lo, hi] = a <= b ? [a, b] : [b, a];
            return (
              snapToFrame(snapped, fps) === snapped &&
              snapToFrame(lo, fps) <= snapToFrame(hi, fps) &&
              a - snapped < 1 / fps &&
              snapped - a <= 1e-6 / fps + 1e-12 * a
            );
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-PLAY-04: stepFrame lands inside the clip on exactly the neighbouring frame, held at the first and last frame", () => {
    expect(
      fc.check(
        fc.property(
          fc.double({ min: 0.01, max: 600, noNaN: true }),
          unit,
          fpsArb,
          directionArb,
          (duration, u, fps, direction) => {
            const time = u * duration;
            const next = stepFrame({ time, fps, direction, duration });
            const last = Math.max(0, Math.ceil(duration * fps - 1e-6) - 1);
            const expected = Math.min(last, Math.max(0, frameIndexAt(time, fps) + direction));
            return next >= 0 && next <= duration && frameIndexAt(next, fps) === expected;
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-PLAY-05: formatTimecode fields stay in range and read back to the frame index at the rounded rate", () => {
    expect(
      fc.check(
        fc.property(fc.double({ min: 0, max: 36_000, noNaN: true }), fpsArb, (seconds, fps) => {
          const rate = Math.max(1, Math.round(fps));
          const parts = formatTimecode(seconds, fps).split(":").map(Number);
          const [hh, mm, ss, ff] = parts.length === 4 ? parts : [0, ...parts];
          if (hh === undefined || mm === undefined || ss === undefined || ff === undefined) {
            return false;
          }
          return (
            ff < rate &&
            ss < 60 &&
            (parts.length === 3 || mm < 60) &&
            ((hh * 60 + mm) * 60 + ss) * rate + ff === frameIndexAt(seconds, rate)
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-PLAY-06: filmstripTimestamps gives one ordered time per tile inside [0, duration) for clips of at least 1 ms", () => {
    expect(
      fc.check(
        fc.property(
          fc.double({ min: 1e-3, max: 3600, noNaN: true }),
          fc.double({ min: -5, max: 300, noNaN: true }),
          (duration, count) => {
            const times = filmstripTimestamps({ duration, count });
            return (
              times.length === Math.max(0, Math.floor(count)) &&
              times.every(
                (t, i) => t >= 0 && t < duration && (i === 0 || (times[i - 1] ?? Infinity) <= t),
              )
            );
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  // duration 0.0005 s, one tile: Math.min(duration - 1e-3, ...) = -0.0005, a negative timestamp,
  // though the doc says every time is clamped inside [0, duration).
  it.fails("CEX-PLAY-01: filmstripTimestamps never returns a time outside [0, duration)", () => {
    const durationArb = fc.oneof(
      fc.double({ min: 1e-6, max: 0.01, noNaN: true }),
      fc.double({ min: 0.01, max: 3600, noNaN: true }),
    );
    fc.assert(
      fc.property(durationArb, fc.integer({ min: 1, max: 64 }), (duration, count) => {
        const times = filmstripTimestamps({ duration, count });
        expect(times.every((t) => t >= 0 && t < duration)).toBe(true);
      }),
      { numRuns: 300, examples: [[0.0005, 1]] },
    );
  });
});

// ---------------------------------------------------------------------------
// export-plan.ts and export-codecs.ts

const AAC_SOURCE: SourceAudio = { codec: "aac", decodable: true };

/** Whether a fresh export in `format` can encode its video and, with audio, its sound. */
const canWriteFormat = (
  format: VideoExportFormat,
  hasAudio: boolean,
  encodableAudio: ReadonlySet<ExportAudioCodec>,
  encodableVideo: ReadonlySet<ExportVideoCodec>,
): boolean =>
  chooseVideoEncoder({ format, encodable: encodableVideo }).kind === "encode" &&
  chooseAudioExport({
    ranges: [{ speed: 1, volume: 1, muted: false }],
    fadeIn: 0,
    fadeOut: 0,
    format,
    source: hasAudio ? { codec: null, decodable: true } : null,
    encodable: encodableAudio,
    keyHints: false,
  }).kind !== "unsupported";

describe("video export plan and codecs", () => {
  it("INV-EXP-01: planVideoExport is empty exactly when nothing is kept, and carries getOutputDuration, clamped fades and an all-muted flag", () => {
    expect(
      fc.check(
        fc.property(fullStateArb, frameArb, (state, frame) => {
          const plan = planVideoExport({ state, frame });
          const ranges = getExportRanges(state);
          if (plan.kind === "empty") return getKeptVideoDuration(state.segments) <= 1e-6;
          return (
            ranges.length > 0 &&
            near(plan.outputDuration, getOutputDuration(state), 1e-9) &&
            plan.fadeIn === clampVideoFade(state.fadeIn) &&
            plan.fadeOut === clampVideoFade(state.fadeOut) &&
            plan.muted === ranges.every((r) => r.muted) &&
            plan.format === state.exportFormat &&
            plan.rotation === state.rotation &&
            plan.flipX === state.flipX
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-EXP-02: a trim plan is one 1x range with no transform or sound change, and every such document without a crop gets one", () => {
    expect(
      fc.check(
        fc.property(fullStateArb, frameArb, (state, frame) => {
          const plan = planVideoExport({ state, frame });
          const ranges = getExportRanges(state);
          const only = ranges[0];
          const plain =
            ranges.length === 1 &&
            only !== undefined &&
            only.speed === 1 &&
            state.rotation === 0 &&
            !state.flipX &&
            (only.muted ||
              (only.volume === 1 &&
                clampVideoFade(state.fadeIn) === 0 &&
                clampVideoFade(state.fadeOut) === 0));
          const trimImpliesPlain =
            plan.kind !== "trim" || (plain && JSON.stringify(plan.range) === JSON.stringify(only));
          const plainWithoutCrop = plain && getActiveCrop(state) === null;
          return trimImpliesPlain && (!plainWithoutCrop || plan.kind === "trim");
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-EXP-03: a re-encode plan's crop is even and inside the turned frame, and its output size is that crop or the turned frame", () => {
    expect(
      fc.check(
        fc.property(fullStateArb, frameArb, (state, frame) => {
          const plan = planVideoExport({ state, frame });
          if (plan.kind !== "reencode") return true;
          const turned = orientedFrameSize(frame, state.rotation);
          const { crop } = plan;
          if (crop === null) {
            return plan.outputWidth === turned.width && plan.outputHeight === turned.height;
          }
          return (
            getActiveCrop(state) !== null &&
            crop.width % 2 === 0 &&
            crop.height % 2 === 0 &&
            crop.left + crop.width <= turned.width &&
            crop.top + crop.height <= turned.height &&
            plan.outputWidth === crop.width &&
            plan.outputHeight === crop.height
          );
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-EXP-04: a trim plan never needs its audio rewritten: an AAC source is copied into MP4 (or has no audio) even without an encoder", () => {
    expect(
      fc.check(
        fc.property(fullStateArb, frameArb, (state, frame) => {
          const plan = planVideoExport({ state, frame });
          if (plan.kind !== "trim") return true;
          const audio = chooseAudioExport({
            ranges: [plan.range],
            fadeIn: plan.fadeIn,
            fadeOut: plan.fadeOut,
            format: "mp4",
            source: AAC_SOURCE,
            encodable: new Set(),
            keyHints: false,
          });
          return audio.kind === (plan.muted ? "none" : "copy");
        }),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-EXP-05: chooseVideoEncoder picks the first encodable candidate and refuses only when none is encodable", () => {
    const codecs: ExportVideoCodec[] = ["avc", "vp9", "vp8", "av1"];
    const results = (["mp4", "webm"] as const).flatMap((format) =>
      subsets(codecs).map((encodable) => {
        const choice = chooseVideoEncoder({ format, encodable });
        const candidates = videoEncodeCandidates(format);
        const first = candidates.find((c) => encodable.has(c));
        return choice.kind === "encode" ? choice.codec === first : first === undefined;
      }),
    );
    expect(results.every(Boolean)).toBe(true);
    fc.assert(
      fc.property(formatArb, fc.shuffledSubarray(codecs), (format, listed) => {
        const choice = chooseVideoEncoder({ format, encodable: new Set(listed) });
        const first = videoEncodeCandidates(format).find((c) => listed.includes(c));
        expect(choice.kind === "encode" ? choice.codec : undefined).toBe(first);
      }),
      RUNS,
    );
  });

  it("INV-EXP-06: chooseAudioExport has no audio exactly when nothing is heard, copies only untouched copyable audio, and encodes only the container's codec", () => {
    const rangeArb: fc.Arbitrary<AudioRange> = fc.record({
      speed: fc.constantFrom(0.5, 1, 2),
      volume: fc.constantFrom(0, 1, 2),
      muted: fc.boolean(),
    });
    const sourceArb: fc.Arbitrary<SourceAudio> = fc.option(
      fc.record({
        codec: fc.constantFrom<string | null>("aac", "opus", "vorbis", "mp3", null),
        decodable: fc.boolean(),
      }),
    );
    const encodableArb = fc.subarray<ExportAudioCodec>(["aac", "opus"]).map((xs) => new Set(xs));
    const copyable: Readonly<Record<VideoExportFormat, readonly (string | null)[]>> = {
      mp4: ["aac"],
      webm: ["opus", "vorbis"],
    };
    expect(
      fc.check(
        fc.property(
          fc.array(rangeArb, { maxLength: 4 }),
          fc.constantFrom(0, 1),
          fc.constantFrom(0, 2),
          formatArb,
          sourceArb,
          encodableArb,
          (ranges, fadeIn, fadeOut, format, source, encodable) => {
            const args = { ranges, fadeIn, fadeOut, format, source, encodable, keyHints: false };
            const choice = chooseAudioExport(args);
            const target = format === "mp4" ? "aac" : "opus";
            const silent = source === null || ranges.every((r) => r.muted);
            const withTarget = chooseAudioExport({
              ...args,
              encodable: new Set([...encodable, target]),
            });
            switch (choice.kind) {
              case "none":
                return silent;
              case "copy":
                return (
                  !silent &&
                  !audioNeedsProcessing({ ranges, fadeIn, fadeOut }) &&
                  copyable[format].includes(source?.codec ?? null)
                );
              case "encode":
                return !silent && choice.codec === target && encodable.has(target);
              case "drop":
                return !silent && source?.decodable === false;
              case "unsupported":
                return !silent && !encodable.has(target) && withTarget.kind === "encode";
              default: {
                const _exhaustive: never = choice;
                return _exhaustive;
              }
            }
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-EXP-07: resolveVideoExportFormat falls back to WebM only from MP4 whose audio can't be encoded, when WebM's audio and video work, asking the slow check only then", async () => {
    expect(
      (
        await fc.check(
          fc.asyncProperty(
            formatArb,
            fc.option(
              fc.record({
                codec: fc.constantFrom<string | null>("aac", "opus", null),
                decodable: fc.boolean(),
              }),
            ),
            fc.subarray<ExportAudioCodec>(["aac", "opus"]),
            fc.boolean(),
            fc.boolean(),
            async (selected, source, encodable, muted, webmVideo) => {
              let asked = 0;
              const audio = {
                ranges: [{ speed: 1, volume: 0.5, muted }],
                fadeIn: 0,
                fadeOut: 0,
                source,
                encodable: new Set(encodable),
              };
              const choice = await resolveVideoExportFormat({
                ...audio,
                selected,
                canWriteWebmVideo: async () => {
                  asked++;
                  return webmVideo;
                },
              });
              const unsupported = (format: VideoExportFormat): boolean =>
                chooseAudioExport({ ...audio, format, keyHints: false }).kind === "unsupported";
              const shouldAsk = selected === "mp4" && unsupported("mp4") && !unsupported("webm");
              const fallback = shouldAsk && webmVideo;
              return (
                (asked === 1) === shouldAsk &&
                asked <= 1 &&
                choice.kind === (fallback ? "fallback" : "selected") &&
                choice.format === (fallback ? "webm" : selected)
              );
            },
          ),
          RUNS,
        )
      ).counterexample,
    ).toBeNull();
  });

  it("INV-EXP-08: findCopyStart returns the nearest keyframe within half a frame, and null only when none is that close", () => {
    expect(
      fc.check(
        fc.property(
          fc.double({ min: 0, max: 100, noNaN: true }),
          fc.array(fc.double({ min: -0.2, max: 0.2, noNaN: true }), { maxLength: 6 }),
          fc.double({ min: 1, max: 240, noNaN: true }),
          (start, offsets, frameRate) => {
            const keyframes = offsets.map((o) => start + o);
            const found = findCopyStart({ start, frameRate, keyframes });
            const tolerance = 0.5 / frameRate + 1e-6;
            const close = keyframes.filter((k) => Math.abs(k - start) <= tolerance);
            if (found === null) return close.length === 0;
            return (
              keyframes.includes(found) &&
              Math.abs(found - start) <= tolerance &&
              close.every((k) => Math.abs(found - start) <= Math.abs(k - start))
            );
          },
        ),
        RUNS,
      ).counterexample,
    ).toBeNull();
  });

  it("INV-EXP-09: the default export format can be written (by chooseVideoEncoder and chooseAudioExport) whenever any format can, preferring MP4", () => {
    const audioCodecs: ExportAudioCodec[] = ["aac", "opus"];
    const videoCodecs: ExportVideoCodec[] = ["avc", "vp9", "vp8", "av1"];
    const results = [false, true].flatMap((hasAudio) =>
      subsets(audioCodecs).flatMap((encodableAudio) =>
        subsets(videoCodecs).map((encodableVideo) => {
          const chosen = defaultVideoExportFormat({ hasAudio, encodableAudio, encodableVideo });
          const mp4 = canWriteFormat("mp4", hasAudio, encodableAudio, encodableVideo);
          const webm = canWriteFormat("webm", hasAudio, encodableAudio, encodableVideo);
          return chosen === (mp4 ? "mp4" : webm ? "webm" : "mp4");
        }),
      ),
    );
    expect(results.every(Boolean)).toBe(true);
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.shuffledSubarray(audioCodecs),
        fc.shuffledSubarray(videoCodecs),
        (hasAudio, audio, video) => {
          const encodableAudio = new Set(audio);
          const encodableVideo = new Set(video);
          const chosen = defaultVideoExportFormat({ hasAudio, encodableAudio, encodableVideo });
          const mp4 = canWriteFormat("mp4", hasAudio, encodableAudio, encodableVideo);
          const webm = canWriteFormat("webm", hasAudio, encodableAudio, encodableVideo);
          expect(chosen).toBe(mp4 || !webm ? "mp4" : "webm");
          expect(
            !(mp4 || webm) || canWriteFormat(chosen, hasAudio, encodableAudio, encodableVideo),
          ).toBe(true);
        },
      ),
      RUNS,
    );
  });
});
