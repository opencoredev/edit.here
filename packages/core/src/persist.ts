/**
 * Parsers for editor state read back from local storage after a reload. Stored state is
 * untrusted: it may come from an older build with a different shape, or be cut short by a full
 * disk. Each parser returns the typed state, or null when anything is off, and the editor then
 * starts fresh instead of crashing.
 */
import { clampNormalizedRect, createInitialVideoState, FULL_RECT } from "./operations";
import { clampVideoFade, clampVideoSpeed, clampVideoVolume } from "./video/adjust";
import type {
  AnnotationStyle,
  BackgroundPreset,
  FrameConfig,
  ImageAnnotation,
  ImageDocumentState,
  ImageLayer,
  NormalizedPoint,
  NormalizedRect,
  RedactionBox,
  VideoDocumentState,
  VideoSegment,
} from "./types";

/*
 * Hand-written decoders. Each takes untrusted input and returns a fresh value holding only the
 * fields it knows, in declaration order, or INVALID. They accept and reject exactly what the
 * Effect Schema version did (test/persist-decode-parity.test.ts), at a fraction of the cost.
 * An optional field that is present must be valid; present but undefined is invalid.
 */
const INVALID = Symbol("invalid");
type Invalid = typeof INVALID;
type Fields = { readonly [key: string]: unknown };

const isFields = (input: unknown): input is Fields =>
  typeof input === "object" && input !== null && !Array.isArray(input);
const isFinite = (input: unknown): input is number =>
  typeof input === "number" && Number.isFinite(input);
const isString = (input: unknown): input is string => typeof input === "string";
const isBoolean = (input: unknown): input is boolean => typeof input === "boolean";
const isStringOrNull = (input: unknown): input is string | null =>
  input === null || typeof input === "string";
const oneOf =
  <const T extends string | number>(values: readonly T[]) =>
  (input: unknown): input is T =>
    values.includes(input as T);

function decodeArray<T>(
  input: unknown,
  decode: (item: unknown) => T | Invalid,
): readonly T[] | Invalid {
  if (!Array.isArray(input)) return INVALID;
  const out: T[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const item = decode(input[i]);
    if (item === INVALID) return INVALID;
    out.push(item);
  }
  return out;
}

function decodeRect(input: unknown): NormalizedRect | Invalid {
  if (!isFields(input)) return INVALID;
  const { x, y, width, height } = input;
  if (!isFinite(x) || !isFinite(y) || !isFinite(width) || !isFinite(height)) return INVALID;
  return { x, y, width, height };
}

function decodePoint(input: unknown): NormalizedPoint | Invalid {
  if (!isFields(input)) return INVALID;
  const { x, y } = input;
  if (!isFinite(x) || !isFinite(y)) return INVALID;
  return { x, y };
}

const isRedactionStyle = oneOf(["blackout", "blur", "pixelate"]);

function decodeRedaction(input: unknown): RedactionBox | Invalid {
  if (!isFields(input)) return INVALID;
  const { id, style, intensity } = input;
  if (!isString(id)) return INVALID;
  const rect = decodeRect(input.rect);
  if (rect === INVALID || !isRedactionStyle(style) || !isFinite(intensity)) return INVALID;
  return { id, rect, style, intensity };
}

const isStrokeKind = oneOf(["pen", "highlighter"]);

function decodeAnnotation(input: unknown): ImageAnnotation | Invalid {
  if (!isFields(input)) return INVALID;
  const { kind } = input;
  if (kind === "image") {
    const { id, assetId, naturalWidth, naturalHeight, radius } = input;
    if (!isString(id) || !isString(assetId)) return INVALID;
    const rect = decodeRect(input.rect);
    if (rect === INVALID || !isFinite(naturalWidth) || !isFinite(naturalHeight)) return INVALID;
    if (!isFinite(radius)) return INVALID;
    const layer: ImageLayer = {
      id,
      kind: "image",
      assetId,
      rect,
      naturalWidth,
      naturalHeight,
      radius,
    };
    // Added with layer cropping; older saves leave it out.
    if (!("crop" in input)) return layer;
    const crop = decodeRect(input.crop);
    return crop === INVALID ? INVALID : { ...layer, crop };
  }
  const { id, color, size } = input;
  if (!isString(id) || !isString(color) || !isFinite(size)) return INVALID;
  if (isStrokeKind(kind)) {
    const points = decodeArray(input.points, decodePoint);
    if (points === INVALID || points.length === 0) return INVALID;
    return { id, color, size, kind, points };
  }
  switch (kind) {
    case "arrow": {
      const from = decodePoint(input.from);
      const to = decodePoint(input.to);
      return from === INVALID || to === INVALID ? INVALID : { id, color, size, kind, from, to };
    }
    case "rectangle": {
      const rect = decodeRect(input.rect);
      return rect === INVALID ? INVALID : { id, color, size, kind, rect };
    }
    case "text": {
      const at = decodePoint(input.at);
      const { text } = input;
      return at === INVALID || !isString(text) ? INVALID : { id, color, size, kind, at, text };
    }
    default:
      return INVALID;
  }
}

/** Presets before the mesh backgrounds, each mapped to the closest current one. */
const LEGACY_PRESET_MAP = {
  hyper: "azure",
  ember: "solstice",
  mojave: "dusk",
  emerald: "lagoon",
  iris: "orchid",
  obsidian: "graphite",
  silver: "mist",
  paper: "linen",
} as const satisfies Record<string, BackgroundPreset>;

const LEGACY_PRESETS = Object.keys(LEGACY_PRESET_MAP) as (keyof typeof LEGACY_PRESET_MAP)[];

const isLegacyPreset = (preset: string): preset is keyof typeof LEGACY_PRESET_MAP =>
  Object.hasOwn(LEGACY_PRESET_MAP, preset);

const isPreset = oneOf([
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
  ...LEGACY_PRESETS,
]);
const isCustomMode = oneOf(["solid", "gradient"]);

type StoredFrame = Omit<FrameConfig, "preset"> & {
  readonly preset: BackgroundPreset | keyof typeof LEGACY_PRESET_MAP;
};

function decodeFrame(input: unknown): StoredFrame | Invalid {
  if (!isFields(input)) return INVALID;
  const { enabled, preset, customMode, customColor, customColorEnd, customAngle } = input;
  const { padding, radius, shadow } = input;
  if (!isBoolean(enabled) || !isPreset(preset) || !isCustomMode(customMode)) return INVALID;
  if (!isString(customColor) || !isString(customColorEnd) || !isFinite(customAngle)) {
    return INVALID;
  }
  if (!isFinite(padding) || !isFinite(radius) || !isBoolean(shadow)) return INVALID;
  return {
    enabled,
    preset,
    customMode,
    customColor,
    customColorEnd,
    customAngle,
    padding,
    radius,
    shadow,
  };
}

function decodeAnnotationStyle(input: unknown): AnnotationStyle | Invalid {
  if (!isFields(input)) return INVALID;
  const { color, size } = input;
  return isString(color) && isFinite(size) ? { color, size } : INVALID;
}

const isImageTool = oneOf([
  "select",
  "pen",
  "highlighter",
  "arrow",
  "rectangle",
  "text",
  "crop",
  "redact",
  "frame",
]);
const isRotation = oneOf([0, 90, 180, 270]);
const isImageExportFormat = oneOf(["image/png", "image/jpeg", "image/webp"]);

function decodeImageState(
  input: unknown,
): (Omit<ImageDocumentState, "frame"> & { readonly frame: StoredFrame }) | Invalid {
  if (!isFields(input)) return INVALID;
  const { tool, rotation, flipX, selectedRedactionId, redactionStyle } = input;
  const { selectedAnnotationId, transparent, exportFormat } = input;
  if (!isImageTool(tool)) return INVALID;
  const crop = decodeRect(input.crop);
  if (crop === INVALID || !isRotation(rotation) || !isBoolean(flipX)) return INVALID;
  const redactions = decodeArray(input.redactions, decodeRedaction);
  if (redactions === INVALID || !isStringOrNull(selectedRedactionId)) return INVALID;
  if (!isRedactionStyle(redactionStyle)) return INVALID;
  const annotations = decodeArray(input.annotations, decodeAnnotation);
  if (annotations === INVALID || !isStringOrNull(selectedAnnotationId)) return INVALID;
  const annotationStyle = decodeAnnotationStyle(input.annotationStyle);
  if (annotationStyle === INVALID) return INVALID;
  const frame = decodeFrame(input.frame);
  if (frame === INVALID || !isBoolean(transparent) || !isImageExportFormat(exportFormat)) {
    return INVALID;
  }
  return {
    tool,
    crop,
    rotation,
    flipX,
    redactions,
    selectedRedactionId,
    redactionStyle,
    annotations,
    selectedAnnotationId,
    annotationStyle,
    frame,
    transparent,
    exportFormat,
  };
}

/**
 * A stored image document, or null. Selections that point at nothing are dropped, the crop is
 * kept inside the image, and an image layer whose picture was not stored is removed.
 */
export function parseImageDocumentState(
  input: unknown,
  assetIds: ReadonlySet<string>,
): ImageDocumentState | null {
  const stored = decodeImageState(input);
  if (stored === INVALID) return null;
  const preset = stored.frame.preset;
  const state: ImageDocumentState = {
    ...stored,
    frame: { ...stored.frame, preset: isLegacyPreset(preset) ? LEGACY_PRESET_MAP[preset] : preset },
  };
  if (state.crop.width <= 0 || state.crop.height <= 0) return null;
  const annotations = state.annotations
    .filter(
      (a) =>
        a.kind !== "image" || (assetIds.has(a.assetId) && a.rect.width > 0 && a.rect.height > 0),
    )
    .map((a): ImageAnnotation => {
      if (a.kind !== "image" || a.crop === undefined) return a;
      // A crop with no area shows nothing; fall back to the whole picture.
      return {
        ...a,
        crop: a.crop.width > 0 && a.crop.height > 0 ? clampNormalizedRect(a.crop) : FULL_RECT,
      };
    });
  return {
    ...state,
    crop: clampNormalizedRect(state.crop),
    annotations,
    selectedAnnotationId: annotations.some((a) => a.id === state.selectedAnnotationId)
      ? state.selectedAnnotationId
      : null,
    selectedRedactionId: state.redactions.some((r) => r.id === state.selectedRedactionId)
      ? state.selectedRedactionId
      : null,
  };
}

const isVideoTool = oneOf(["none", "trim", "crop", "speed", "audio"]);
const isCropAspect = oneOf(["free", "16:9", "9:16", "1:1", "4:5"]);
const isVideoExportFormat = oneOf(["mp4", "webm"]);

/**
 * Reads optional field `key`: absent is undefined, present must pass `check`. Returns INVALID
 * when it is present and fails.
 */
function optionalField<T>(
  input: Fields,
  key: string,
  check: (value: unknown) => value is T,
): T | undefined | Invalid {
  if (!(key in input)) return undefined;
  const value = input[key];
  return check(value) ? value : INVALID;
}

function decodeSegment(input: unknown): VideoSegment | Invalid {
  if (!isFields(input)) return INVALID;
  const { id, start, end, deleted } = input;
  if (!isString(id) || !isFinite(start) || !isFinite(end) || !isBoolean(deleted)) return INVALID;
  // Per-clip overrides, added later; absent means the clip inherits the document's value.
  const volume = optionalField(input, "volume", isFinite);
  const muted = optionalField(input, "muted", isBoolean);
  const speed = optionalField(input, "speed", isFinite);
  if (volume === INVALID || muted === INVALID || speed === INVALID) return INVALID;
  return {
    id,
    start,
    end,
    deleted,
    ...(volume === undefined ? {} : { volume }),
    ...(muted === undefined ? {} : { muted }),
    ...(speed === undefined ? {} : { speed }),
  };
}

type StoredVideoState = Omit<
  VideoDocumentState,
  "rotation" | "flipX" | "speed" | "volume" | "fadeIn" | "fadeOut"
> &
  Partial<
    Pick<VideoDocumentState, "rotation" | "flipX" | "speed" | "volume" | "fadeIn" | "fadeOut">
  >;

function decodeVideoState(input: unknown): StoredVideoState | Invalid {
  if (!isFields(input)) return INVALID;
  // Builds before the tool trays stored only "trim" or "crop"; both still decode.
  const { tool, duration, cropEnabled, cropAspect, muted, exportFormat } = input;
  if (!isVideoTool(tool) || !isFinite(duration)) return INVALID;
  const segments = decodeArray(input.segments, decodeSegment);
  const crop = decodeRect(input.crop);
  if (segments === INVALID || crop === INVALID || !isBoolean(cropEnabled)) return INVALID;
  if (!isCropAspect(cropAspect) || !isBoolean(muted) || !isVideoExportFormat(exportFormat)) {
    return INVALID;
  }
  // Added with rotate, speed and audio controls; older saves leave them out.
  const rotation = optionalField(input, "rotation", isRotation);
  const flipX = optionalField(input, "flipX", isBoolean);
  const speed = optionalField(input, "speed", isFinite);
  const volume = optionalField(input, "volume", isFinite);
  const fadeIn = optionalField(input, "fadeIn", isFinite);
  const fadeOut = optionalField(input, "fadeOut", isFinite);
  if (
    rotation === INVALID ||
    flipX === INVALID ||
    speed === INVALID ||
    volume === INVALID ||
    fadeIn === INVALID ||
    fadeOut === INVALID
  ) {
    return INVALID;
  }
  return {
    tool,
    duration,
    segments,
    crop,
    cropEnabled,
    cropAspect,
    muted,
    exportFormat,
    ...(rotation === undefined ? {} : { rotation }),
    ...(flipX === undefined ? {} : { flipX }),
    ...(speed === undefined ? {} : { speed }),
    ...(volume === undefined ? {} : { volume }),
    ...(fadeIn === undefined ? {} : { fadeIn }),
    ...(fadeOut === undefined ? {} : { fadeOut }),
  };
}

/**
 * A stored video document for a video of `duration` seconds, or null. The segments must still
 * tile the whole timeline in order, so a file whose length changed starts fresh. Fields a
 * stored state lacks take their defaults, and numbers are clamped to their ranges.
 */
export function parseVideoDocumentState(
  input: unknown,
  duration: number,
): VideoDocumentState | null {
  const stored = decodeVideoState(input);
  if (stored === INVALID) return null;
  const defaults = createInitialVideoState(duration);
  const state: VideoDocumentState = {
    tool: stored.tool,
    duration: stored.duration,
    segments: stored.segments.map((s): VideoSegment => ({
      id: s.id,
      start: s.start,
      end: s.end,
      deleted: s.deleted,
      ...(s.volume === undefined ? {} : { volume: clampVideoVolume(s.volume) }),
      ...(s.muted === undefined ? {} : { muted: s.muted }),
      ...(s.speed === undefined ? {} : { speed: clampVideoSpeed(s.speed) }),
    })),
    crop: stored.crop,
    cropEnabled: stored.cropEnabled,
    cropAspect: stored.cropAspect,
    rotation: stored.rotation ?? defaults.rotation,
    flipX: stored.flipX ?? defaults.flipX,
    speed: clampVideoSpeed(stored.speed ?? defaults.speed),
    volume: clampVideoVolume(stored.volume ?? defaults.volume),
    muted: stored.muted,
    fadeIn: clampVideoFade(stored.fadeIn ?? defaults.fadeIn),
    fadeOut: clampVideoFade(stored.fadeOut ?? defaults.fadeOut),
    exportFormat: stored.exportFormat,
  };
  const epsilon = 1e-3;
  if (Math.abs(state.duration - duration) > epsilon) return null;
  const [first] = state.segments;
  const last = state.segments.at(-1);
  if (first === undefined || last === undefined) return null;
  if (Math.abs(first.start) > epsilon || Math.abs(last.end - duration) > epsilon) return null;
  for (let i = 0; i < state.segments.length; i += 1) {
    const segment = state.segments[i];
    const next = state.segments[i + 1];
    if (segment === undefined || segment.end <= segment.start) return null;
    if (next !== undefined && Math.abs(next.start - segment.end) > epsilon) return null;
  }
  if (state.crop.width <= 0 || state.crop.height <= 0) return null;
  return { ...state, crop: clampNormalizedRect(state.crop) };
}
