import * as fc from "fast-check";
import {
  clampNormalizedRect,
  createInitialVideoState,
  formatRelativeTime,
  MIN_RECT_SIZE,
  oldestRecent,
  parseImageDocumentState,
  parseVideoDocumentState,
  recentToPrune,
  sortRecent,
} from "../../src/index";
import type {
  BackgroundPreset,
  ImageAnnotation,
  ImageDocumentState,
  NormalizedRect,
  RecentEntry,
  VideoDocumentState,
  VideoSegment,
} from "../../src/index";
import { counterexample, law } from "./law";

/** Finite doubles in [min, max] with -0 folded to 0, since JSON (and so storage) drops the sign. */
const real = (min: number, max: number) =>
  fc.double({ min, max, noNaN: true }).map((v) => (v === 0 ? 0 : v));

const rawRect = fc.record({
  x: real(-2, 3),
  y: real(-2, 3),
  width: real(-2, 3),
  height: real(-2, 3),
});
const positiveRect = fc.record({
  x: real(-2, 3),
  y: real(-2, 3),
  width: real(0.001, 3),
  height: real(0.001, 3),
});
const clampedRect = rawRect.map((r) => clampNormalizedRect(r));
const point = fc.record({ x: real(-1, 2), y: real(-1, 2) });

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function insideUnit(rect: NormalizedRect, minSize: number): boolean {
  return (
    rect.width >= minSize &&
    rect.height >= minSize &&
    rect.x >= 0 &&
    rect.y >= 0 &&
    rect.x + rect.width <= 1 + 1e-12 &&
    rect.y + rect.height <= 1 + 1e-12
  );
}

function omitKeys(value: object, keys: ReadonlySet<string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([k]) => !keys.has(k)));
}

const viaJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

// ---------------------------------------------------------------------------
// Image documents

const ANNOTATION_IDS = ["a1", "a2", "a3", "a4"] as const;
const REDACTION_IDS = ["r1", "r2", "r3"] as const;
const ASSETS: ReadonlySet<string> = new Set(["asset-1", "asset-2"]);
const CURRENT_PRESETS: readonly BackgroundPreset[] = [
  "none",
  "dusk",
  "azure",
  "lagoon",
  "canopy",
  "solstice",
  "orchid",
  "midnight",
  "graphite",
  "mist",
  "linen",
  "custom",
];
const LEGACY_PRESETS = [
  "hyper",
  "ember",
  "mojave",
  "emerald",
  "iris",
  "obsidian",
  "silver",
  "paper",
] as const;

const strokeFields = {
  id: fc.constantFrom(...ANNOTATION_IDS),
  color: fc.constantFrom("#ff3b30", "#ffffff", "#0a84ff"),
  size: real(0, 0.1),
};

const strokeAnnotation: fc.Arbitrary<ImageAnnotation> = fc.oneof(
  fc.record({
    ...strokeFields,
    kind: fc.constantFrom("pen" as const, "highlighter" as const),
    points: fc.array(point, { minLength: 1, maxLength: 4 }),
  }),
  fc.record({ ...strokeFields, kind: fc.constant("arrow" as const), from: point, to: point }),
  fc.record({ ...strokeFields, kind: fc.constant("rectangle" as const), rect: rawRect }),
  fc.record({
    ...strokeFields,
    kind: fc.constant("text" as const),
    at: point,
    text: fc.string({ maxLength: 8 }),
  }),
);

/** An image layer; `assetPool`, `rect` and `crop` decide whether the editor could have saved it. */
const imageLayer = (args: {
  readonly assetPool: readonly string[];
  readonly rect: fc.Arbitrary<NormalizedRect>;
  readonly crop: fc.Arbitrary<NormalizedRect>;
}): fc.Arbitrary<ImageAnnotation> =>
  fc
    .record({
      id: fc.constantFrom(...ANNOTATION_IDS),
      assetId: fc.constantFrom(...args.assetPool),
      rect: args.rect,
      naturalWidth: fc.integer({ min: 1, max: 4000 }),
      naturalHeight: fc.integer({ min: 1, max: 4000 }),
      radius: fc.integer({ min: 0, max: 64 }),
      crop: fc.option(args.crop, { nil: undefined }),
    })
    .map(({ crop, ...layer }) => ({
      ...layer,
      kind: "image" as const,
      ...(crop === undefined ? {} : { crop }),
    }));

const existingOrNull = (ids: readonly string[]): fc.Arbitrary<string | null> =>
  ids.length === 0 ? fc.constant(null) : fc.option(fc.constantFrom(...ids), { nil: null });

const imageShape = <P extends string>(args: {
  readonly crop: fc.Arbitrary<NormalizedRect>;
  readonly annotation: fc.Arbitrary<ImageAnnotation>;
  readonly presets: readonly P[];
  readonly selection: (ids: readonly string[]) => fc.Arbitrary<string | null>;
}) =>
  fc
    .record({
      tool: fc.constantFrom(
        "select" as const,
        "pen" as const,
        "highlighter" as const,
        "arrow" as const,
        "rectangle" as const,
        "text" as const,
        "crop" as const,
        "redact" as const,
        "frame" as const,
      ),
      crop: args.crop,
      rotation: fc.constantFrom(0 as const, 90 as const, 180 as const, 270 as const),
      flipX: fc.boolean(),
      redactions: fc.array(
        fc.record({
          id: fc.constantFrom(...REDACTION_IDS),
          rect: clampedRect,
          style: fc.constantFrom("blackout" as const, "blur" as const, "pixelate" as const),
          intensity: real(0, 1),
        }),
        { maxLength: 3 },
      ),
      redactionStyle: fc.constantFrom("blackout" as const, "blur" as const, "pixelate" as const),
      annotations: fc.array(args.annotation, { maxLength: 5 }),
      annotationStyle: fc.record({
        color: fc.constantFrom("#ff3b30", "#34c759"),
        size: real(0, 0.1),
      }),
      frame: fc.record({
        enabled: fc.boolean(),
        preset: fc.constantFrom(...args.presets),
        customMode: fc.constantFrom("solid" as const, "gradient" as const),
        customColor: fc.constantFrom("#000000", "#ff9500"),
        customColorEnd: fc.constantFrom("#ffffff", "#5856d6"),
        customAngle: real(-360, 720),
        padding: real(0, 400),
        radius: real(0, 120),
        shadow: fc.boolean(),
      }),
      transparent: fc.boolean(),
      exportFormat: fc.constantFrom(
        "image/png" as const,
        "image/jpeg" as const,
        "image/webp" as const,
      ),
    })
    .chain((state) =>
      fc
        .record({
          selectedAnnotationId: args.selection(state.annotations.map((a) => a.id)),
          selectedRedactionId: args.selection(state.redactions.map((r) => r.id)),
        })
        .map((selection) => ({ ...state, ...selection })),
    );

/** States the editor can produce and save: clamped crops, stored assets, live selections. */
const validImageState: fc.Arbitrary<ImageDocumentState> = imageShape<BackgroundPreset>({
  crop: clampedRect,
  annotation: fc.oneof(
    strokeAnnotation,
    imageLayer({ assetPool: [...ASSETS], rect: positiveRect, crop: clampedRect }),
  ),
  presets: CURRENT_PRESETS,
  selection: existingOrNull,
});

/**
 * Stored states as they may come back: unclamped and zero-area rects, legacy presets, missing
 * assets, dangling selections. All still decode.
 */
const rawImageState = imageShape<BackgroundPreset | (typeof LEGACY_PRESETS)[number]>({
  crop: rawRect,
  annotation: fc.oneof(
    strokeAnnotation,
    imageLayer({ assetPool: ["asset-1", "asset-2", "asset-gone"], rect: rawRect, crop: rawRect }),
  ),
  presets: [...CURRENT_PRESETS, ...LEGACY_PRESETS],
  selection: (ids) =>
    fc.oneof(existingOrNull(ids), fc.constantFrom("missing", ...ANNOTATION_IDS, ...REDACTION_IDS)),
});

const assetSubset = fc
  .subarray(["asset-1", "asset-2", "asset-gone"])
  .map((ids): ReadonlySet<string> => new Set(ids));

// ---------------------------------------------------------------------------
// Video documents

const segmentsFor = (duration: number, override: { readonly lo: number; readonly hi: number }) =>
  fc
    .uniqueArray(fc.integer({ min: 1, max: 999 }), { maxLength: 5 })
    .map((cuts) => [0, ...cuts.toSorted((a, b) => a - b).map((k) => (duration * k) / 1000)])
    .chain((starts) =>
      fc
        .array(
          fc.record({
            deleted: fc.boolean(),
            volume: fc.option(real(override.lo, override.hi), { nil: undefined }),
            muted: fc.option(fc.boolean(), { nil: undefined }),
            speed: fc.option(real(override.lo, override.hi), { nil: undefined }),
          }),
          { minLength: starts.length, maxLength: starts.length },
        )
        .map((clips) =>
          clips.map(({ deleted, volume, muted, speed }, i): VideoSegment => ({
            id: `seg-${i}`,
            start: starts[i] ?? 0,
            end: starts[i + 1] ?? duration,
            deleted,
            ...(volume === undefined ? {} : { volume }),
            ...(muted === undefined ? {} : { muted }),
            ...(speed === undefined ? {} : { speed }),
          })),
        ),
    );

const videoShape = (args: {
  readonly crop: fc.Arbitrary<NormalizedRect>;
  readonly speed: fc.Arbitrary<number>;
  readonly volume: fc.Arbitrary<number>;
  readonly fade: fc.Arbitrary<number>;
  readonly override: { readonly lo: number; readonly hi: number };
}): fc.Arbitrary<VideoDocumentState> =>
  real(0.1, 7200).chain((duration) =>
    fc.record({
      tool: fc.constantFrom(
        "none" as const,
        "trim" as const,
        "crop" as const,
        "speed" as const,
        "audio" as const,
      ),
      duration: fc.constant(duration),
      segments: segmentsFor(duration, args.override),
      crop: args.crop,
      cropEnabled: fc.boolean(),
      cropAspect: fc.constantFrom(
        "free" as const,
        "16:9" as const,
        "9:16" as const,
        "1:1" as const,
        "4:5" as const,
      ),
      rotation: fc.constantFrom(0 as const, 90 as const, 180 as const, 270 as const),
      flipX: fc.boolean(),
      speed: args.speed,
      volume: args.volume,
      muted: fc.boolean(),
      fadeIn: args.fade,
      fadeOut: args.fade,
      exportFormat: fc.constantFrom("mp4" as const, "webm" as const),
    }),
  );

const validVideoState = videoShape({
  crop: clampedRect,
  speed: real(0.25, 4),
  volume: real(0, 2),
  fade: real(0, 5),
  override: { lo: 0.25, hi: 2 },
});

/** Stored video states with every number out of range (but finite) and unclamped crops. */
const rawVideoState = videoShape({
  crop: positiveRect,
  speed: real(-1e6, 1e6),
  volume: real(-1e6, 1e6),
  fade: real(-1e6, 1e6),
  override: { lo: -1e6, hi: 1e6 },
});

const inRange = (v: number | undefined, lo: number, hi: number) =>
  v === undefined || (v >= lo && v <= hi);

const OPTIONAL_VIDEO_KEYS = ["rotation", "flipX", "speed", "volume", "fadeIn", "fadeOut"] as const;

// ---------------------------------------------------------------------------
// Recent projects

const stamp = fc.oneof(
  fc.integer({ min: 0, max: 4 }),
  fc.integer({ min: 1.7e12, max: 1.9e12 }),
  fc.constant(Number.MIN_SAFE_INTEGER),
);
const entriesArb = fc.uniqueArray(fc.record({ id: fc.uuid(), updatedAt: stamp }), {
  selector: (e) => e.id,
  maxLength: 20,
});
/** Entries plus a `keep` that is one of them, a stranger, or absent. */
const pruneCase = entriesArb.chain((entries) =>
  fc.record({
    entries: fc.constant(entries),
    keep: fc.oneof(
      fc.constant(undefined),
      fc.uuid(),
      ...(entries.length === 0 ? [] : [fc.constantFrom(...entries.map((e) => e.id))]),
    ),
  }),
);
const maxArb = fc.oneof(
  fc.integer({ min: -3, max: 25 }),
  real(-3, 25),
  fc.constant(Number.POSITIVE_INFINITY),
);

const pruneArgs = (entries: readonly RecentEntry[], max: number, keep: string | undefined) =>
  keep === undefined ? { entries, max } : { entries, max, keep };
const byId = (list: readonly RecentEntry[]) => list.toSorted((a, b) => (a.id < b.id ? -1 : 1));
const oldestArgs = (entries: readonly RecentEntry[], keep: string | undefined) =>
  keep === undefined ? { entries } : { entries, keep };

const MINUTE = 60_000;
const DAY = 86_400_000;
/** Times far enough inside the Date range that a few thousand days either way stay valid. */
const clock = fc.integer({ min: -8.64e15 + 5000 * DAY, max: 8.64e15 - 5000 * DAY });

/** Freshness rank of a label, lower reads more recent: Just now, minutes, hours, days, a date. */
function freshness(label: string): readonly [number, number] {
  if (label === "Just now") return [0, 0];
  const relative = /^(\d+)([mhd]) ago$/.exec(label);
  if (relative === null) return [4, 0];
  return ["mhd".indexOf(relative[2] ?? "") + 1, Number(relative[1])];
}

const anyValue = fc.anything({
  withNullPrototype: true,
  withBigInt: true,
  withDate: true,
  withMap: true,
  withSet: true,
  withTypedArray: true,
  withSparseArray: true,
  withBoxedValues: true,
});

const corrupted = fc
  .tuple(fc.oneof(validImageState, validVideoState), fc.nat(), anyValue)
  .map(([state, pick, junk]) => {
    const keys = Object.keys(state);
    return { ...state, [keys[pick % keys.length] ?? "tool"]: junk };
  });

const optional = new Set<string>(OPTIONAL_VIDEO_KEYS);

const extra = fc.dictionary(
  fc.string({ minLength: 1, maxLength: 6 }).map((k) => `future_${k}`),
  fc.jsonValue(),
  { minKeys: 1, maxKeys: 3 },
);

const drift = fc.oneof(real(-5e-4, 5e-4), real(2e-3, 100), real(-100, -2e-3));

const jitter = fc.oneof(real(-0.0012, 0.0012), fc.constantFrom(0, 0.0004, -0.0004, 0.001));

/** Near-tilings: every stored boundary is off by up to about the parser's 1 ms tolerance. */
const nearTiling = real(0.0005, 60).chain((duration) =>
  fc
    .uniqueArray(fc.integer({ min: 1, max: 9999 }), { maxLength: 5 })
    .map((cuts) => [0, ...cuts.toSorted((a, b) => a - b).map((k) => (duration * k) / 1e4)])
    .chain((starts) =>
      fc
        .array(fc.tuple(jitter, jitter), { minLength: starts.length, maxLength: starts.length })
        .map((jitters) => ({
          duration,
          segments: jitters.map(([js, je], i) => ({
            id: `s${i}`,
            start: (starts[i] ?? 0) + js,
            end: (starts[i + 1] ?? duration) + je,
            deleted: false,
          })),
        })),
    ),
);

const withShuffle = entriesArb.chain((entries) =>
  fc.tuple(fc.constant(entries), fc.shuffledSubarray(entries, { minLength: entries.length })),
);

const limits = [0, 59, 23, 6];

const sharedIdArb = fc.constantFrom("a", "b", "c");

const tieIdArb = fc.oneof(
  fc.string({ maxLength: 3 }),
  fc.constantFrom("e\u0301", "\u00e9", "a", "A"),
);

export const laws = [
  law({
    id: "INV-PERSIST-01",
    claim: "both parsers are total: any input gives a document or null, never a throw",
    arb: fc.oneof(anyValue, corrupted),
    holds: (input, check) => {
      const image = parseImageDocumentState(input, ASSETS);
      const video = parseVideoDocumentState(input, 10);
      check(image === null || typeof image === "object");
      check(video === null || typeof video === "object");
    },
    numRuns: 300,
  }),
  law({
    id: "INV-PERSIST-02",
    claim: "an image state the editor saves reads back unchanged through JSON",
    arb: validImageState,
    holds: (state, check) => {
      check.equal(parseImageDocumentState(viaJson(state), ASSETS), structuredClone(state));
    },
    numRuns: 200,
  }),
  law({
    id: "INV-PERSIST-03",
    claim: "parseImageDocumentState is idempotent: a repaired state needs no more repair",
    arb: fc.tuple(rawImageState, assetSubset),
    holds: ([raw, assets], check) => {
      const once = parseImageDocumentState(raw, assets);
      check.equal(once === null ? null : parseImageDocumentState(viaJson(once), assets), once);
    },
    numRuns: 200,
  }),
  law({
    id: "INV-PERSIST-04",
    claim: "a parsed image keeps its crop and every layer crop inside the picture, with area",
    arb: rawImageState,
    holds: (raw, check) => {
      const parsed = parseImageDocumentState(raw, ASSETS);
      const layerCrops = (parsed?.annotations ?? []).flatMap((a) =>
        a.kind === "image" && a.crop !== undefined ? [a.crop] : [],
      );
      const rects = parsed === null ? [] : [parsed.crop, ...layerCrops];
      check(rects.every((r) => insideUnit(r, MIN_RECT_SIZE)));
      check.is(parsed === null, raw.crop.width <= 0 || raw.crop.height <= 0);
    },
    numRuns: 200,
  }),
  law({
    id: "INV-PERSIST-05",
    claim:
      "a parsed image has no dangling references: selections exist, layers have stored pictures",
    arb: fc.tuple(rawImageState, assetSubset),
    holds: ([raw, assets], check) => {
      const parsed = parseImageDocumentState(raw, assets);
      const annotations = parsed?.annotations ?? [];
      const selA = parsed?.selectedAnnotationId ?? null;
      const selR = parsed?.selectedRedactionId ?? null;
      check(selA === null || annotations.some((a) => a.id === selA));
      check(selR === null || (parsed?.redactions ?? []).some((r) => r.id === selR));
      check(
        annotations.every(
          (a) =>
            a.kind !== "image" || (assets.has(a.assetId) && a.rect.width > 0 && a.rect.height > 0),
        ),
      );
      check(CURRENT_PRESETS.includes(parsed?.frame.preset ?? "none"));
    },
    numRuns: 200,
  }),
  law({
    id: "INV-PERSIST-06",
    claim: "assets only filter image layers: fewer assets give the same result minus their layers",
    arb: fc.tuple(rawImageState, assetSubset, assetSubset),
    holds: ([raw, a, b], check) => {
      const small = new Set([...a].filter((id) => b.has(id)));
      const fromBig = parseImageDocumentState(raw, new Set([...a, ...b]));
      const fromSmall = parseImageDocumentState(raw, small);
      const kept = (fromBig?.annotations ?? []).filter(
        (x) => x.kind !== "image" || small.has(x.assetId),
      );
      check.equal(fromSmall?.annotations ?? [], kept);
      check.is(fromSmall === null, fromBig === null);
    },
    numRuns: 200,
  }),
  law({
    id: "INV-PERSIST-07",
    claim: "a save cut short (any required top-level key missing) is rejected, never half-loaded",
    arb: fc.tuple(validImageState, validVideoState),
    holds: ([image, video], check) => {
      const imageResults = Object.keys(image).map((key) =>
        parseImageDocumentState(omitKeys(image, new Set([key])), ASSETS),
      );
      const videoResults = Object.keys(video)
        .filter((key) => !optional.has(key))
        .map((key) => parseVideoDocumentState(omitKeys(video, new Set([key])), video.duration));
      check([...imageResults, ...videoResults].every((r) => r === null));
    },
    numRuns: 60,
  }),
  law({
    id: "INV-PERSIST-08",
    claim: "fields from a newer build are ignored: extra keys change nothing",
    arb: fc.tuple(rawImageState, rawVideoState, extra),
    holds: ([image, video, more], check) => {
      const image0 = parseImageDocumentState(image, ASSETS);
      check.equal(parseImageDocumentState({ ...image, ...more }, ASSETS), image0);
      check.equal(
        parseImageDocumentState({ ...image, frame: { ...image.frame, ...more } }, ASSETS),
        image0,
      );
      check.equal(
        parseVideoDocumentState({ ...video, ...more }, video.duration),
        parseVideoDocumentState(video, video.duration),
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-PERSIST-09",
    claim: "parsers never mutate the stored value they read",
    arb: fc.tuple(rawImageState, rawVideoState),
    holds: ([image, video], check) => {
      const imageCopy = structuredClone(image);
      const videoCopy = structuredClone(video);
      parseImageDocumentState(deepFreeze(image), ASSETS);
      parseVideoDocumentState(deepFreeze(video), video.duration);
      check.equal(structuredClone(image), imageCopy);
      check.equal(structuredClone(video), videoCopy);
    },
    numRuns: 200,
  }),
  law({
    id: "INV-PERSIST-10",
    claim: "a video state the editor saves reads back unchanged through JSON",
    arb: validVideoState,
    holds: (state, check) => {
      check.equal(parseVideoDocumentState(viaJson(state), state.duration), structuredClone(state));
    },
    numRuns: 200,
  }),
  law({
    id: "INV-PERSIST-11",
    claim: "a video save from before rotate, speed and audio reads as that save with defaults",
    arb: fc.tuple(validVideoState, fc.subarray([...OPTIONAL_VIDEO_KEYS])),
    holds: ([state, dropped], check) => {
      const defaults = createInitialVideoState(state.duration);
      const filled = Object.fromEntries(dropped.map((k) => [k, defaults[k]]));
      check.equal(parseVideoDocumentState(omitKeys(state, new Set(dropped)), state.duration), {
        ...state,
        ...filled,
      });
    },
    numRuns: 200,
  }),
  law({
    id: "INV-PERSIST-12",
    claim: "a video whose length changed by more than 1 ms starts fresh; float drift does not",
    arb: fc.tuple(validVideoState, drift),
    holds: ([state, delta], check) => {
      const parsed = parseVideoDocumentState(viaJson(state), state.duration + delta);
      check.is(parsed === null, Math.abs(delta) > 1e-3);
    },
    numRuns: 200,
  }),
  law({
    id: "INV-PERSIST-13",
    claim:
      "a parsed video has every number in range and keeps exactly the per-clip overrides it had",
    arb: rawVideoState,
    holds: (raw, check) => {
      const parsed = parseVideoDocumentState(raw, raw.duration);
      check(parsed !== null, "parsed is not null");
      const state = parsed ?? createInitialVideoState(raw.duration);
      check(inRange(state.speed, 0.25, 4) && inRange(state.volume, 0, 2));
      check(inRange(state.fadeIn, 0, 5) && inRange(state.fadeOut, 0, 5));
      check(insideUnit(state.crop, MIN_RECT_SIZE));
      check(state.segments.every((s) => inRange(s.speed, 0.25, 4) && inRange(s.volume, 0, 2)));
      check.equal(
        state.segments.map((s) => Object.keys(s).toSorted()),
        raw.segments.map((s) => Object.keys(s).toSorted()),
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-PERSIST-14",
    claim: "parseVideoDocumentState is idempotent on what it returns",
    arb: rawVideoState,
    holds: (raw, check) => {
      const once = parseVideoDocumentState(raw, raw.duration);
      const twice = once === null ? null : parseVideoDocumentState(viaJson(once), raw.duration);
      check.equal(twice, once);
    },
    numRuns: 200,
  }),
  // Input: segments a [0, 0.0005] then b [-0.0004, 10] for a 10 s video. Each boundary is within
  // the parser's 1 ms float tolerance, so it accepts b starting before a: the timeline runs out of
  // order and reaches before 0. The tolerance is checked per boundary, never against the order.
  law({
    id: "INV-PERSIST-15",
    claim: "parsed video segments are in timeline order",
    arb: fc.tuple(nearTiling),
    holds: ([{ duration, segments }], check) => {
      const parsed = parseVideoDocumentState(
        { ...createInitialVideoState(duration), segments },
        duration,
      );
      const list = parsed?.segments ?? [];
      check(
        list.every((s, i) => {
          const prev = list[i - 1];
          return (
            s.start < s.end && (prev === undefined || (s.start > prev.start && s.end > prev.end))
          );
        }),
      );
    },
    pins: [
      [
        {
          duration: 10,
          segments: [
            { id: "a", start: 0, end: 0.0005, deleted: false },
            { id: "b", start: -0.0004, end: 10, deleted: false },
          ],
        },
      ],
    ] satisfies [{ duration: number; segments: VideoSegment[] }][],
    numRuns: 400,
  }),
  law({
    id: "INV-RECENT-01",
    claim: "sortRecent is a permutation ordered newest first, ties by id",
    arb: entriesArb,
    holds: (entries, check) => {
      const sorted = sortRecent(entries);
      check.equal(byId(sorted), byId(entries));
      const ordered = sorted.every((e, i) => {
        const prev = sorted[i - 1];
        return (
          prev === undefined ||
          prev.updatedAt > e.updatedAt ||
          (prev.updatedAt === e.updatedAt && prev.id < e.id)
        );
      });
      check(ordered);
    },
    numRuns: 200,
  }),
  law({
    id: "INV-RECENT-02",
    claim: "sortRecent ignores input order and is idempotent",
    arb: withShuffle,
    holds: ([entries, shuffled], check) => {
      check.equal(sortRecent(shuffled), sortRecent(entries));
      check.equal(sortRecent(sortRecent(entries)), sortRecent(entries));
    },
    numRuns: 200,
  }),
  law({
    id: "INV-RECENT-03",
    claim: "recents helpers never mutate their input",
    arb: fc.tuple(pruneCase, maxArb),
    holds: ([{ entries, keep }, max], check) => {
      const copy = structuredClone(entries);
      const frozen = deepFreeze(entries);
      sortRecent(frozen);
      recentToPrune(pruneArgs(frozen, max, keep));
      oldestRecent(oldestArgs(frozen, keep));
      check.equal(structuredClone(entries), copy);
    },
    numRuns: 200,
  }),
  law({
    id: "INV-RECENT-04",
    claim:
      "recentToPrune leaves at most max projects (plus keep), prunes no more than needed, never keep",
    arb: fc.tuple(pruneCase, maxArb),
    holds: ([{ entries, keep }, max], check) => {
      const pruned = recentToPrune(pruneArgs(entries, max, keep));
      const ids = new Set(entries.map((e) => e.id));
      const limit = Math.max(0, Math.floor(max));
      const keepIn = keep !== undefined && ids.has(keep);
      const left = entries.length - pruned.length;
      check.is(new Set(pruned).size, pruned.length);
      check(pruned.every((id) => ids.has(id) && id !== keep));
      check(left <= Math.max(limit, keepIn ? 1 : 0));
      check(left >= Math.min(entries.length, limit));
    },
    numRuns: 200,
  }),
  law({
    id: "INV-RECENT-05",
    claim: "recentToPrune drops the oldest: every pruned project sorts after every kept one",
    arb: fc.tuple(pruneCase, maxArb),
    holds: ([{ entries, keep }, max], check) => {
      const rank = new Map(sortRecent(entries).map((e, i) => [e.id, i]));
      const pruned = new Set(recentToPrune(pruneArgs(entries, max, keep)));
      const keptRanks = entries
        .filter((e) => !pruned.has(e.id) && e.id !== keep)
        .map((e) => rank.get(e.id) ?? -1);
      const prunedRanks = [...pruned].map((id) => rank.get(id) ?? -1);
      check(Math.min(...prunedRanks) > Math.max(...keptRanks));
    },
    numRuns: 200,
  }),
  law({
    id: "INV-RECENT-06",
    claim: "recentToPrune is monotone in max and idempotent on what it keeps",
    arb: fc.tuple(pruneCase, maxArb, maxArb),
    holds: ([{ entries, keep }, m1, m2], check) => {
      const lo = Math.min(m1, m2);
      const hi = Math.max(m1, m2);
      const prunedLo = new Set(recentToPrune(pruneArgs(entries, lo, keep)));
      const prunedHi = recentToPrune(pruneArgs(entries, hi, keep));
      check(prunedHi.every((id) => prunedLo.has(id)));
      const left = entries.filter((e) => !prunedLo.has(e.id));
      check.equal(recentToPrune(pruneArgs(left, lo, keep)), []);
    },
    numRuns: 200,
  }),
  law({
    id: "INV-RECENT-07",
    claim:
      "oldestRecent is null only when keep is all there is, and names what pruning one slot drops",
    arb: pruneCase,
    holds: ({ entries, keep }, check) => {
      const oldest = oldestRecent(oldestArgs(entries, keep));
      check.is(
        oldest === null,
        entries.every((e) => e.id === keep),
      );
      check.is(oldest !== null && oldest === keep, false);
      check.equal(
        recentToPrune(pruneArgs(entries, entries.length - 1, keep)),
        oldest === null ? [] : [oldest],
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-RECENT-08",
    claim:
      "evicting oldestRecent one at a time until max fit removes exactly what recentToPrune names",
    arb: fc.tuple(pruneCase, fc.integer({ min: 0, max: 22 })),
    holds: ([{ entries, keep }, max], check) => {
      let left: readonly RecentEntry[] = entries;
      const evicted: string[] = [];
      for (;;) {
        const next = left.length > max ? oldestRecent(oldestArgs(left, keep)) : null;
        if (next === null) break;
        evicted.push(next);
        left = left.filter((e) => e.id !== next);
      }
      check.equal(evicted.toSorted(), recentToPrune(pruneArgs(entries, max, keep)).toSorted());
    },
    numRuns: 200,
  }),
  law({
    id: "INV-RECENT-09",
    claim: "relative labels stay in range (1-59m, 1-23h, 1-6d) and the future reads Just now",
    arb: fc.tuple(clock, fc.integer({ min: -DAY, max: 7 * DAY - 1 })),
    holds: ([now, elapsed], check) => {
      const [tier, n] = freshness(formatRelativeTime({ time: now - elapsed, now }));
      check(tier < 4 && (tier === 0 || (n >= 1 && n <= (limits[tier] ?? 0))));
      check.is(tier === 0, elapsed < MINUTE);
    },
    numRuns: 200,
  }),
  law({
    id: "INV-RECENT-10",
    claim: "labels never read fresher as more time passes",
    arb: fc.tuple(
      clock,
      fc.integer({ min: -DAY, max: 30 * DAY }),
      fc.integer({ min: 0, max: 30 * DAY }),
    ),
    holds: ([now, elapsed, more], check) => {
      const [t1, n1] = freshness(formatRelativeTime({ time: now - elapsed, now }));
      const [t2, n2] = freshness(formatRelativeTime({ time: now - elapsed - more, now }));
      check(t1 < t2 || (t1 === t2 && n1 <= n2));
    },
    numRuns: 200,
  }),
  law({
    id: "INV-RECENT-11",
    claim: "within a week the label depends only on elapsed time, not on the clock",
    arb: fc.tuple(clock, clock, fc.integer({ min: -DAY, max: 7 * DAY - 1 })),
    holds: ([a, b, elapsed], check) => {
      check.is(
        formatRelativeTime({ time: a - elapsed, now: a }),
        formatRelativeTime({ time: b - elapsed, now: b }),
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-RECENT-12",
    claim: "after a week the label is the day of the month, with a year exactly when years differ",
    arb: fc.tuple(clock, fc.integer({ min: 7 * DAY, max: 4000 * DAY })),
    holds: ([now, elapsed], check) => {
      const time = now - elapsed;
      const date = /^([A-Z][a-z]{2}) (\d{1,2})(?:, (-?\d+))?$/.exec(
        formatRelativeTime({ time, now }),
      );
      const sameYear = new Date(time).getFullYear() === new Date(now).getFullYear();
      check(date !== null, "date is not null");
      check.is(date?.[3] === undefined, sameYear);
      check.is(Number(date?.[2]), new Date(time).getDate());
    },
    numRuns: 200,
  }),
  // Input: entries [{ id: "a", updatedAt: 2 }, { id: "a", updatedAt: 1 }], max 1, keep "a".
  // Only the first copy of keep is protected, so the second is pruned and "a" gets deleted.
  // Latent: IndexedDB keys are unique, so the web caller cannot pass duplicates today.
  counterexample({
    id: "CEX-RECENT-01",
    claim: "recentToPrune never returns keep",
    arb: fc.tuple(
      fc.array(fc.record({ id: sharedIdArb, updatedAt: stamp }), { maxLength: 8 }),
      fc.integer({ min: 0, max: 5 }),
      sharedIdArb,
    ),
    holds: ([entries, max, keep], check) => {
      check(
        !recentToPrune({ entries, max, keep }).includes(keep),
        "recentToPrune({ entries, max, keep }) does not contain keep",
      );
    },
    pin: [
      [
        { id: "a", updatedAt: 2 },
        { id: "a", updatedAt: 1 },
      ],
      1,
      "a",
    ] satisfies [RecentEntry[], number, string],
    numRuns: 300,
  }),
  // Input: entries [{ id: "a", updatedAt: 1 }], max NaN. Math.max(0, NaN) is NaN and slice(NaN)
  // is slice(0), so an invalid limit deletes every project instead of none.
  // Latent: the web caller always passes MAX_RECENT_PROJECTS.
  counterexample({
    id: "CEX-RECENT-02",
    claim: "an invalid (NaN) limit never deletes saved projects",
    arb: fc.tuple(entriesArb),
    holds: ([entries], check) => {
      check.equal(recentToPrune({ entries, max: Number.NaN }), []);
    },
    pin: [[{ id: "a", updatedAt: 1 }]] satisfies [RecentEntry[]],
    numRuns: 100,
  }),
  // Input: two projects saved at the same time with ids "e\u0301" and "\u00e9" (one letter in
  // NFD and NFC). localeCompare calls them equal, so the tie keeps input order and the list
  // order depends on how storage returned it. Latent: project ids are UUIDs today.
  counterexample({
    id: "CEX-RECENT-03",
    claim: "sortRecent's order does not depend on input order for distinct ids",
    arb: fc.tuple(tieIdArb, tieIdArb, stamp),
    holds: ([idA, idB, updatedAt], check) => {
      const a = { id: idA, updatedAt };
      const b = { id: idB, updatedAt };
      check(
        idA === idB || JSON.stringify(sortRecent([a, b])) === JSON.stringify(sortRecent([b, a])),
      );
    },
    pin: ["e\u0301", "\u00e9", 1] satisfies [string, string, number],
    numRuns: 300,
  }),
];
