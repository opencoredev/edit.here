import { isDeepStrictEqual } from "node:util";
import * as fc from "fast-check";
import {
  addImageAnnotation,
  ANNOTATION_COLORS,
  ANNOTATION_SIZE_MAX,
  ANNOTATION_SIZE_MIN,
  annotationAt,
  annotationBounds,
  annotationChangeRegion,
  annotationListChange,
  annotationOrder,
  annotationPixelRange,
  annotationShapeBounds,
  annotationSizeFromPixels,
  annotationSizeToPixels,
  annotationToSource,
  annotationToView,
  applyAnnotationStyle,
  applyRedactionStyle,
  BACKGROUND_PRESETS,
  BASE_VIEW_RECT,
  blobStops,
  bringAnnotationForward,
  canRedo,
  canUndo,
  canvasBackgroundCss,
  clampNormalizedRect,
  commitImageState,
  COMPOSITION_REACH,
  compositionPieces,
  createHistory,
  createImageDocument,
  createImageHistory,
  createInitialImageState,
  createRedaction,
  cropImageLayer,
  croppedPixelSize,
  duplicateImageAnnotation,
  enterFrameTool,
  estimateTextWidth,
  frameBackground,
  frameBackgroundCss,
  FULL_RECT,
  gradientLine,
  hitsAnnotation,
  imageCompositionBounds,
  imageDocumentChanged,
  imageLayerCrop,
  imageLayerCropPixels,
  imageLayerPlacement,
  imageLayers,
  isExpandedComposition,
  isImageLayer,
  isStrokeAnnotation,
  isUsableAnnotation,
  moveAnnotation,
  orientPoint,
  placeImageLayer,
  planRedactionRepaint,
  quarterTurns,
  redoImageState,
  removeImageAnnotation,
  replaceImageAnnotation,
  resizeAnnotation,
  resizeBox,
  rotationFromQuarterTurns,
  sameAnnotationControls,
  selectedAnnotation,
  selectImageTool,
  sendAnnotationBackward,
  setImageLayerCrop,
  sourcePointToView,
  sourceRectToView,
  textAnchorCorner,
  textAnchorFromTopLeft,
  textAnnotationBox,
  undoImageState,
  unionRects,
  unorientPoint,
  viewPointToSource,
  type AnnotationStyle,
  type BackgroundPreset,
  type CanvasBackground,
  type CornerHandle,
  type FrameConfig,
  type HitContext,
  type ImageAnnotation,
  type ImageDocumentState,
  type ImageExportFormat,
  type ImageGeometry,
  type ImageHistory,
  type ImageLayer,
  type ImageRotation,
  type ImageTool,
  type MeshBlob,
  type NormalizedPoint,
  type NormalizedRect,
  type PixelRect,
  type RedactionBox,
  type RedactionFootprint,
  type RedactionStyle,
  type StrokeAnnotation,
  type StrokeKind,
} from "../../src/index";
import { counterexample, law, type Check } from "./law";

const RUNS = 200;

const ROTATIONS: readonly ImageRotation[] = [0, 90, 180, 270];
const TOOLS: readonly ImageTool[] = [
  "select",
  "pen",
  "highlighter",
  "arrow",
  "rectangle",
  "text",
  "crop",
  "redact",
  "frame",
];
const STROKE_KINDS: readonly StrokeKind[] = ["pen", "highlighter", "arrow", "rectangle", "text"];
const CORNERS: readonly CornerHandle[] = ["nw", "ne", "sw", "se"];
const PRESETS: readonly BackgroundPreset[] = [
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
const FORMATS: readonly ImageExportFormat[] = ["image/png", "image/jpeg", "image/webp"];

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function close(a: number, b: number, eps = 1e-9): boolean {
  return Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b));
}

function closePoint(a: NormalizedPoint, b: NormalizedPoint, eps = 1e-9): boolean {
  return close(a.x, b.x, eps) && close(a.y, b.y, eps);
}

function closeRect(a: NormalizedRect, b: NormalizedRect, eps = 1e-9): boolean {
  return (
    close(a.x, b.x, eps) &&
    close(a.y, b.y, eps) &&
    close(a.width, b.width, eps) &&
    close(a.height, b.height, eps)
  );
}

function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function withId<A extends ImageAnnotation>(annotation: A, id: string): A {
  return { ...annotation, id };
}

// ---------------------------------------------------------------------------
// Arbitraries

const unit = fc.double({ min: 0, max: 1, noNaN: true });
const near = fc.double({ min: -0.5, max: 1.5, noNaN: true });
const delta = fc.double({ min: -1, max: 1, noNaN: true });
const extent = fc.double({ min: 0.02, max: 0.8, noNaN: true });
const anyNumber = fc.oneof(
  fc.double(),
  fc.constantFrom(0, -0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
);
const edgy = fc.oneof(
  near,
  fc.constantFrom(0, -0, 1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
);
const pointArb = fc.record({ x: near, y: near });
const rotationArb = fc.constantFrom(...ROTATIONS);
const orientationArb = fc.record({ rotation: rotationArb, flipX: fc.boolean() });
const cropArb = fc
  .record({ x: near, y: near, width: near, height: near })
  .map((rect) => clampNormalizedRect(rect));
const geometryArb: fc.Arbitrary<ImageGeometry> = fc.record({
  crop: cropArb,
  rotation: rotationArb,
  flipX: fc.boolean(),
});
const viewPixels = fc.integer({ min: 50, max: 2000 });
const viewSizeArb = fc.record({ width: viewPixels, height: viewPixels });
const sourcePixels = fc.integer({ min: 50, max: 4000 });
const sourceSizeArb = fc.record({ width: sourcePixels, height: sourcePixels });
const contextArb: fc.Arbitrary<HitContext> = fc.record({
  source: sourceSizeArb,
  geometry: geometryArb,
  view: viewSizeArb,
});
const colorArb = fc.constantFrom(...ANNOTATION_COLORS.map((c) => c.hex));
const hexArb = fc
  .integer({ min: 0, max: 0xffffff })
  .map((n) => "#" + n.toString(16).padStart(6, "0"));
const strokeSizeArb = fc.double({
  min: ANNOTATION_SIZE_MIN,
  max: ANNOTATION_SIZE_MAX,
  noNaN: true,
});
const strokeKindArb = fc.constantFrom(...STROKE_KINDS);
const toolArb = fc.constantFrom(...TOOLS);
const styleArb: fc.Arbitrary<AnnotationStyle> = fc.record({ color: colorArb, size: strokeSizeArb });
const stylePatchArb: fc.Arbitrary<Partial<AnnotationStyle>> = fc.record(
  { color: colorArb, size: strokeSizeArb },
  { requiredKeys: [] },
);
const redactionStyleArb = fc.constantFrom<RedactionStyle>("blackout", "blur", "pixelate");

function strokeArb(id: string): fc.Arbitrary<StrokeAnnotation> {
  const base = { id: fc.constant(id), color: colorArb, size: strokeSizeArb };
  return fc.oneof(
    fc.record({
      ...base,
      kind: fc.constantFrom("pen" as const, "highlighter" as const),
      points: fc.array(pointArb, { minLength: 1, maxLength: 6 }),
    }),
    fc.record({ ...base, kind: fc.constant("arrow" as const), from: pointArb, to: pointArb }),
    fc.record({
      ...base,
      kind: fc.constant("rectangle" as const),
      rect: fc.record({ x: near, y: near, width: extent, height: extent }),
    }),
    fc.record({
      ...base,
      kind: fc.constant("text" as const),
      at: pointArb,
      text: fc.string({ minLength: 1, maxLength: 12 }),
    }),
  );
}

const layerCoord = fc.double({ min: -2, max: 3, noNaN: true });

function layerArb(id: string): fc.Arbitrary<ImageLayer> {
  return fc
    .record({
      rect: fc.record({ x: layerCoord, y: layerCoord, width: extent, height: extent }),
      naturalWidth: fc.integer({ min: 1, max: 4000 }),
      naturalHeight: fc.integer({ min: 1, max: 4000 }),
      radius: fc.integer({ min: 0, max: 40 }),
      crop: fc.option(cropArb, { nil: null }),
    })
    .map(({ crop, ...rest }): ImageLayer => {
      const layer: ImageLayer = { id, kind: "image", assetId: "asset-" + id, ...rest };
      return crop === null ? layer : { ...layer, crop };
    });
}

function annotationArb(id: string): fc.Arbitrary<ImageAnnotation> {
  return fc.oneof({ weight: 4, arbitrary: strokeArb(id) }, { weight: 1, arbitrary: layerArb(id) });
}

const annotationListArb = fc
  .array(annotationArb("x"), { maxLength: 6 })
  .map((list) => list.map((annotation, index) => withId(annotation, "a" + String(index))));

const selectionArb = fc.option(fc.constantFrom("a0", "a1", "a2", "zz"), { nil: null });

const stateArb: fc.Arbitrary<ImageDocumentState> = fc
  .record({
    geometry: geometryArb,
    annotations: annotationListArb,
    tool: fc.oneof(fc.constant<ImageTool>("select"), toolArb),
    selectedAnnotationId: selectionArb,
    annotationStyle: styleArb,
  })
  .map(({ geometry, ...rest }) => ({ ...createInitialImageState(), ...geometry, ...rest }));

const frameArb: fc.Arbitrary<FrameConfig> = fc.record({
  enabled: fc.boolean(),
  preset: fc.constantFrom(...PRESETS),
  customMode: fc.constantFrom("solid" as const, "gradient" as const),
  customColor: hexArb,
  customColorEnd: hexArb,
  customAngle: fc.integer({ min: 0, max: 359 }),
  padding: fc.integer({ min: 0, max: 512 }),
  radius: fc.integer({ min: 0, max: 256 }),
  shadow: fc.boolean(),
});

function redactionArb(id: string): fc.Arbitrary<RedactionBox> {
  return fc
    .record({ rect: cropArb, style: redactionStyleArb, intensity: unit })
    .map((box) => createRedaction({ id, ...box }));
}

const redactionListArb = fc
  .array(redactionArb("x"), { maxLength: 4 })
  .map((list) => list.map((box, index) => ({ ...box, id: "r" + String(index) })));

const docArb: fc.Arbitrary<ImageDocumentState> = fc
  .record({
    state: stateArb,
    redactions: redactionListArb,
    selectedRedactionId: fc.option(fc.constantFrom("r0", "r1", "zz"), { nil: null }),
    redactionStyle: redactionStyleArb,
    transparent: fc.boolean(),
    frame: frameArb,
    exportFormat: fc.constantFrom(...FORMATS),
  })
  .map(({ state, ...rest }) => ({ ...state, ...rest }));

type ViewPatch = Partial<
  Pick<
    ImageDocumentState,
    | "tool"
    | "selectedAnnotationId"
    | "selectedRedactionId"
    | "redactionStyle"
    | "exportFormat"
    | "annotationStyle"
  >
>;

const viewPatchArb: fc.Arbitrary<ViewPatch> = fc.record(
  {
    tool: toolArb,
    selectedAnnotationId: selectionArb,
    selectedRedactionId: fc.option(fc.constantFrom("r0", "r1", "zz"), { nil: null }),
    redactionStyle: redactionStyleArb,
    exportFormat: fc.constantFrom(...FORMATS),
    annotationStyle: styleArb,
  },
  { requiredKeys: [] },
);

/** One change to a field that undo history records. */
type DocEdit =
  | { readonly kind: "crop"; readonly crop: NormalizedRect }
  | { readonly kind: "rotate" }
  | { readonly kind: "flip" }
  | { readonly kind: "transparent" }
  | { readonly kind: "redaction"; readonly box: RedactionBox }
  | { readonly kind: "annotation"; readonly annotation: ImageAnnotation }
  | { readonly kind: "frame"; readonly frame: FrameConfig };

const docEditArb: fc.Arbitrary<DocEdit> = fc.oneof(
  cropArb.map((crop): DocEdit => ({ kind: "crop", crop })),
  fc.constant<DocEdit>({ kind: "rotate" }),
  fc.constant<DocEdit>({ kind: "flip" }),
  fc.constant<DocEdit>({ kind: "transparent" }),
  redactionArb("new").map((box): DocEdit => ({ kind: "redaction", box })),
  annotationArb("new").map((annotation): DocEdit => ({ kind: "annotation", annotation })),
  frameArb.map((frame): DocEdit => ({ kind: "frame", frame })),
);

/** The state after the edit, or null when the edit would leave the document as it is. */
function applyDocEdit(state: ImageDocumentState, edit: DocEdit): ImageDocumentState | null {
  switch (edit.kind) {
    case "crop": {
      const { crop } = state;
      const same =
        crop.x === edit.crop.x &&
        crop.y === edit.crop.y &&
        crop.width === edit.crop.width &&
        crop.height === edit.crop.height;
      return same ? null : { ...state, crop: edit.crop };
    }
    case "rotate":
      return { ...state, rotation: rotationFromQuarterTurns(quarterTurns(state.rotation) + 1) };
    case "flip":
      return { ...state, flipX: !state.flipX };
    case "transparent":
      return { ...state, transparent: !state.transparent };
    case "redaction":
      return { ...state, redactions: [...state.redactions, edit.box] };
    case "annotation":
      return { ...state, annotations: [...state.annotations, edit.annotation] };
    case "frame":
      return isDeepStrictEqual(edit.frame, state.frame) ? null : { ...state, frame: edit.frame };
    default: {
      const _exhaustive: never = edit;
      return _exhaustive;
    }
  }
}

function docFields(state: ImageDocumentState) {
  return {
    crop: state.crop,
    rotation: state.rotation,
    flipX: state.flipX,
    redactions: state.redactions,
    annotations: state.annotations,
    transparent: state.transparent,
    frame: state.frame,
  };
}

function carriedView(state: ImageDocumentState) {
  return {
    tool: state.tool,
    redactionStyle: state.redactionStyle,
    exportFormat: state.exportFormat,
    annotationStyle: state.annotationStyle,
  };
}

type SessionOp =
  | { readonly kind: "edit"; readonly edit: DocEdit }
  | { readonly kind: "view"; readonly patch: ViewPatch }
  | { readonly kind: "draw"; readonly annotation: ImageAnnotation }
  | { readonly kind: "box"; readonly box: RedactionBox }
  | { readonly kind: "erase" }
  | { readonly kind: "undo" }
  | { readonly kind: "redo" };

const sessionArb: fc.Arbitrary<readonly SessionOp[]> = fc.array(
  fc.oneof(
    docEditArb.map((edit): SessionOp => ({ kind: "edit", edit })),
    viewPatchArb.map((patch): SessionOp => ({ kind: "view", patch })),
    annotationArb("d").map((annotation): SessionOp => ({ kind: "draw", annotation })),
    redactionArb("b").map((box): SessionOp => ({ kind: "box", box })),
    fc.constant<SessionOp>({ kind: "erase" }),
    fc.constant<SessionOp>({ kind: "undo" }),
    fc.constant<SessionOp>({ kind: "redo" }),
  ),
  { maxLength: 16 },
);

function stepSession(history: ImageHistory, op: SessionOp, index: number): ImageHistory {
  const state = history.present;
  switch (op.kind) {
    case "edit": {
      const next = applyDocEdit(state, op.edit);
      return next === null ? history : commitImageState(history, next);
    }
    case "view":
      return commitImageState(history, { ...state, ...op.patch });
    case "draw":
      return commitImageState(
        history,
        addImageAnnotation(state, withId(op.annotation, "d" + String(index))),
      );
    case "box": {
      const box = { ...op.box, id: "b" + String(index) };
      return commitImageState(history, {
        ...state,
        redactions: [...state.redactions, box],
        selectedRedactionId: box.id,
      });
    }
    case "erase":
      return state.selectedAnnotationId === null
        ? history
        : commitImageState(history, removeImageAnnotation(state, state.selectedAnnotationId));
    case "undo":
      return undoImageState(history);
    case "redo":
      return redoImageState(history);
    default: {
      const _exhaustive: never = op;
      return _exhaustive;
    }
  }
}

// ---------------------------------------------------------------------------
// Annotation geometry helpers

/** Every coordinate of an annotation's geometry, in a fixed order. */
function coords(annotation: ImageAnnotation): readonly number[] {
  switch (annotation.kind) {
    case "pen":
    case "highlighter":
      return annotation.points.flatMap((p) => [p.x, p.y]);
    case "arrow":
      return [annotation.from.x, annotation.from.y, annotation.to.x, annotation.to.y];
    case "rectangle":
    case "image":
      return [annotation.rect.x, annotation.rect.y, annotation.rect.width, annotation.rect.height];
    case "text":
      return [annotation.at.x, annotation.at.y];
    default: {
      const _exhaustive: never = annotation;
      return _exhaustive;
    }
  }
}

/** What a translation by (dx, dy) adds to each of the coords. */
function shiftOf(annotation: ImageAnnotation, dx: number, dy: number): readonly number[] {
  switch (annotation.kind) {
    case "pen":
    case "highlighter":
      return annotation.points.flatMap(() => [dx, dy]);
    case "arrow":
      return [dx, dy, dx, dy];
    case "rectangle":
    case "image":
      return [dx, dy, 0, 0];
    case "text":
      return [dx, dy];
    default: {
      const _exhaustive: never = annotation;
      return _exhaustive;
    }
  }
}

/** The annotation with its geometry blanked, so the rest can be compared exactly. */
function nonGeometry(annotation: ImageAnnotation): ImageAnnotation {
  switch (annotation.kind) {
    case "pen":
    case "highlighter":
      return { ...annotation, points: [] };
    case "arrow":
      return { ...annotation, from: { x: 0, y: 0 }, to: { x: 0, y: 0 } };
    case "rectangle":
    case "image":
      return { ...annotation, rect: FULL_RECT };
    case "text":
      return { ...annotation, at: { x: 0, y: 0 } };
    default: {
      const _exhaustive: never = annotation;
      return _exhaustive;
    }
  }
}

function expectShifted(
  check: Check,
  before: readonly number[],
  after: readonly number[],
  shift: readonly number[],
): void {
  check.is(after.length, before.length);
  after.forEach((value, index) => {
    const expected = (before[index] ?? Number.NaN) + (shift[index] ?? Number.NaN);
    check(close(value, expected, 1e-8), "coord " + String(index));
  });
}

function expectSameAnnotation(
  check: Check,
  a: ImageAnnotation,
  b: ImageAnnotation,
  eps = 1e-9,
): void {
  check.equal(nonGeometry(a), nonGeometry(b));
  const ca = coords(a);
  const cb = coords(b);
  check.is(ca.length, cb.length);
  ca.forEach((value, index) => {
    check(close(value, cb[index] ?? Number.NaN, eps), "coord " + String(index));
  });
}

/** View points that lie on the annotation itself: its vertices, ends, corners or box center. */
function ownPoints(annotation: ImageAnnotation, context: HitContext): readonly NormalizedPoint[] {
  const shown = annotationToView(annotation, context.geometry);
  switch (shown.kind) {
    case "pen":
    case "highlighter":
      return shown.points;
    case "arrow":
      return [shown.from, shown.to];
    case "rectangle": {
      const r = shown.rect;
      return [
        { x: r.x, y: r.y },
        { x: r.x + r.width, y: r.y },
        { x: r.x + r.width, y: r.y + r.height },
        { x: r.x, y: r.y + r.height },
      ];
    }
    case "text":
    case "image": {
      const b = annotationBounds(annotation, context);
      return [{ x: b.x + b.width / 2, y: b.y + b.height / 2 }];
    }
    default: {
      const _exhaustive: never = shown;
      return _exhaustive;
    }
  }
}

function cornerSides(corner: CornerHandle): { readonly east: boolean; readonly south: boolean } {
  return { east: corner === "ne" || corner === "se", south: corner === "sw" || corner === "se" };
}

function oppositeCorner(box: NormalizedRect, corner: CornerHandle): NormalizedPoint {
  const { east, south } = cornerSides(corner);
  return { x: east ? box.x : box.x + box.width, y: south ? box.y : box.y + box.height };
}

function draggedCorner(box: NormalizedRect, corner: CornerHandle): NormalizedPoint {
  const { east, south } = cornerSides(corner);
  return { x: east ? box.x + box.width : box.x, y: south ? box.y + box.height : box.y };
}

/** The rounded slider value once the size a pixel value maps to is stored and shown again. */
function sliderShows(kind: StrokeKind, longEdge: number, pixels: number): number {
  const size = annotationSizeFromPixels({ pixels, kind, longEdge });
  return Math.round(annotationSizeToPixels({ size, kind, longEdge }));
}

function expectSliderRoundTrips(check: Check, kind: StrokeKind, longEdge: number, t: number): void {
  const range = annotationPixelRange({ kind, longEdge });
  check(Number.isInteger(range.min) && Number.isInteger(range.max), "whole-pixel range");
  check(range.min >= 1, "range starts at 1 px or more");
  check(range.max > range.min, "range holds more than one value");
  const picked = Math.round(range.min + t * (range.max - range.min));
  for (const pixels of [range.min, picked, range.max]) {
    check.is(sliderShows(kind, longEdge, pixels), pixels, kind + " long edge " + String(longEdge));
  }
}

const sourceRectArb = fc.record({ x: near, y: near, width: extent, height: extent });

const textLayoutArb = fc.record({
  text: fc.string({ maxLength: 20 }),
  fontSize: fc.double({ min: 1, max: 200, noNaN: true }),
  view: viewSizeArb,
  orientation: orientationArb,
});

const labelLayoutArb = fc.record({
  text: fc.string({ minLength: 1, maxLength: 12 }),
  fontSize: fc.double({ min: 1, max: 60, noNaN: true }),
  view: viewSizeArb,
  orientation: orientationArb,
});

const spotArb = fc.record({
  u: fc.double({ min: -0.3, max: 1.3, noNaN: true }),
  v: fc.double({ min: -0.3, max: 1.3, noNaN: true }),
});

/** The point at fractions (u, v) of a bounding box. */
function spotPoint(
  b: NormalizedRect,
  { u, v }: { readonly u: number; readonly v: number },
): NormalizedPoint {
  return { x: b.x + u * b.width, y: b.y + v * b.height };
}

const hitToleranceArb = fc.double({ min: 0, max: 20, noNaN: true });
const jitterArb = fc.double({ min: -0.05, max: 0.05, noNaN: true });

const growthArb = fc.record({
  width: fc.integer({ min: 0, max: 2000 }),
  height: fc.integer({ min: 0, max: 2000 }),
});

const restylePen: StrokeAnnotation = {
  id: "a0",
  kind: "pen",
  color: "#ff3b30",
  size: 0.005,
  points: [{ x: 0, y: 0 }],
};
const restylePinned: ImageDocumentState = {
  ...createInitialImageState(),
  annotations: [restylePen],
  selectedAnnotationId: "a0",
};

const looseRect = fc.record({
  x: fc.double({ min: -10, max: 10, noNaN: true }),
  y: fc.double({ min: -10, max: 10, noNaN: true }),
  width: fc.double({ min: 0, max: 10, noNaN: true }),
  height: fc.double({ min: 0, max: 10, noNaN: true }),
});

const reachLo = -COMPOSITION_REACH;
const reachHi = 1 + COMPOSITION_REACH;
const reachBoundsArb = fc
  .record({
    x0: fc.double({ min: reachLo, max: 0, noNaN: true }),
    y0: fc.double({ min: reachLo, max: 0, noNaN: true }),
    x1: fc.double({ min: 1, max: reachHi, noNaN: true }),
    y1: fc.double({ min: 1, max: reachHi, noNaN: true }),
  })
  .map(({ x0, y0, x1, y1 }) => ({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 }));
const fractionArb = fc.record({ u: unit, v: unit, w: unit, h: unit });
const sideArb = fc.double({ min: 0.001, max: reachHi, noNaN: true });

const naturalArb = fc.record({
  width: fc.integer({ min: 1, max: 6000 }),
  height: fc.integer({ min: 1, max: 6000 }),
});
const anySourceArb = fc.record({
  width: fc.integer({ min: 1, max: 4000 }),
  height: fc.integer({ min: 1, max: 4000 }),
});

const layerWithCrop = layerArb("l");
const rawCropArb = fc.record({ x: edgy, y: edgy, width: edgy, height: edgy });

const boxArb = fc.record({
  x: fc.double({ min: -1, max: 2, noNaN: true }),
  y: fc.double({ min: -1, max: 2, noNaN: true }),
  width: fc.double({ min: 0.01, max: 2, noNaN: true }),
  height: fc.double({ min: 0.01, max: 2, noNaN: true }),
});
const cornerArb = fc.constantFrom(...CORNERS);
const resizableArb = annotationArb("r").filter((a) => a.kind !== "arrow");
const arrowArb = fc.record({
  id: fc.constant("arrow"),
  kind: fc.constant("arrow" as const),
  color: colorArb,
  size: strokeSizeArb,
  from: pointArb,
  to: pointArb,
});

const redactionPinned: ImageDocumentState = {
  ...createInitialImageState(),
  redactions: [createRedaction({ id: "r0", rect: FULL_RECT, style: "blackout" })],
  selectedRedactionId: "r0",
};

// ---------------------------------------------------------------------------
// A toy renderer on a small grid, as in image-repaint.test.ts: a drawing blends into each pixel
// of its footprint on its own, while a picture over redactions rewrites its whole footprint from
// everything under it, as a pixelate or blur box does.

const SIZE = 24;

const mix = (a: number, b: number) => (Math.imul(a ^ b, 0x9e3779b1) + 0x7f4a7c15) | 0;

function paint(args: {
  readonly annotations: readonly ImageAnnotation[];
  readonly footprints: ReadonlyMap<ImageAnnotation, PixelRect | null>;
  readonly tags: ReadonlyMap<ImageAnnotation, number>;
  readonly redacted: boolean;
}): Int32Array {
  const grid = Int32Array.from({ length: SIZE * SIZE }, (_, i) => i * 7919);
  for (const annotation of args.annotations) {
    const r = args.footprints.get(annotation) ?? null;
    const tag = args.tags.get(annotation) ?? 0;
    if (r === null) continue;
    let read = tag;
    for (let y = r.y; y < r.y + r.height; y += 1) {
      for (let x = r.x; x < r.x + r.width; x += 1) {
        const i = y * SIZE + x;
        grid[i] = mix(grid[i] ?? 0, tag);
        read = mix(read, grid[i] ?? 0);
      }
    }
    if (annotation.kind !== "image" || !args.redacted) continue;
    for (let y = r.y; y < r.y + r.height; y += 1) {
      for (let x = r.x; x < r.x + r.width; x += 1) grid[y * SIZE + x] = mix(read, x * 31 + y);
    }
  }
  return grid;
}

type ToyItem = { readonly layer: boolean; readonly footprint: PixelRect | null };

const toyItemArb: fc.Arbitrary<ToyItem> = fc.record({
  layer: fc.boolean(),
  footprint: fc.option(
    fc
      .record({
        x: fc.integer({ min: 0, max: SIZE - 1 }),
        y: fc.integer({ min: 0, max: SIZE - 1 }),
        w: fc.nat(),
        h: fc.nat(),
      })
      .map(({ x, y, w, h }) => ({
        x,
        y,
        width: 1 + (w % (SIZE - x)),
        height: 1 + (h % (SIZE - y)),
      })),
    { nil: null, freq: 10 },
  ),
});

type ToyEdit = { readonly replace: boolean; readonly index: number; readonly item: ToyItem };

const toyEditArb: fc.Arbitrary<ToyEdit> = fc.record({
  replace: fc.boolean(),
  index: fc.nat(),
  item: toyItemArb,
});

/** Fresh annotation objects for the toy items, with their footprints and paint tags. */
function toyScene(items: readonly ToyItem[], edit: ToyEdit) {
  const footprints = new Map<ImageAnnotation, PixelRect | null>();
  const tags = new Map<ImageAnnotation, number>();
  const make = (item: ToyItem, n: number): ImageAnnotation => {
    const annotation: ImageAnnotation = item.layer
      ? {
          kind: "image",
          id: "l" + String(n),
          assetId: "asset",
          rect: { x: 0.2, y: 0.2, width: 0.5, height: 0.5 },
          naturalWidth: 100,
          naturalHeight: 100,
          radius: 0,
        }
      : {
          kind: "pen",
          id: "s" + String(n),
          color: "#ff0000",
          size: 0.01,
          points: [{ x: 0.1, y: 0.5 }],
        };
    footprints.set(annotation, item.footprint);
    tags.set(annotation, (n + 1) * 104729);
    return annotation;
  };
  const before = items.map((item, n) => make(item, n));
  const added = make(edit.item, items.length);
  const after =
    edit.replace && before.length > 0
      ? before.with(edit.index % before.length, added)
      : [...before, added];
  return { before, after, footprints, tags };
}

// The stand-in for a blur or pixelate pass from image-redaction-repaint.test.ts: every written
// pixel becomes a hash of the box key and every pixel it reads.
const W = 48;
const H = 32;

function footprintOf(write: PixelRect, margin: number): RedactionFootprint {
  const x0 = Math.max(0, write.x - margin);
  const y0 = Math.max(0, write.y - margin);
  const x1 = Math.min(W, write.x + write.width + margin);
  const y1 = Math.min(H, write.y + write.height + margin);
  return {
    key: [write.x, write.y, write.width, write.height, margin].join(","),
    write,
    read: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
  };
}

function inside(rect: PixelRect, x: number, y: number): boolean {
  return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}

function runBox(grid: number[], footprint: RedactionFootprint): void {
  let h = 0;
  for (const ch of footprint.key) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  for (let y = footprint.read.y; y < footprint.read.y + footprint.read.height; y += 1) {
    for (let x = footprint.read.x; x < footprint.read.x + footprint.read.width; x += 1) {
      h = (h * 16777619 + (grid[y * W + x] ?? 0)) >>> 0;
    }
  }
  for (let y = footprint.write.y; y < footprint.write.y + footprint.write.height; y += 1) {
    for (let x = footprint.write.x; x < footprint.write.x + footprint.write.width; x += 1) {
      grid[y * W + x] = (h + x * 7 + y * 13) >>> 0;
    }
  }
}

const baseGrid = (): number[] => Array.from({ length: W * H }, (_, i) => i * 2654435761);

function fullRender(boxes: readonly RedactionFootprint[]): number[] {
  const grid = baseGrid();
  for (const b of boxes) runBox(grid, b);
  return grid;
}

/** Applies a plan the way the canvas cache does. */
function repaintBoxes(
  grid: readonly number[],
  previous: readonly RedactionFootprint[],
  next: readonly RedactionFootprint[],
): readonly number[] {
  const plan = planRedactionRepaint({ previous, next });
  switch (plan.kind) {
    case "none":
      return grid;
    case "full":
      return fullRender(next);
    case "partial": {
      const base = baseGrid();
      const out = [...grid];
      for (let y = 0; y < H; y += 1) {
        for (let x = 0; x < W; x += 1) {
          if (plan.region.some((r) => inside(r, x, y))) out[y * W + x] = base[y * W + x] ?? 0;
        }
      }
      for (const index of plan.reapply) {
        const b = next[index];
        if (b !== undefined) runBox(out, b);
      }
      return out;
    }
    default: {
      const _exhaustive: never = plan;
      return _exhaustive;
    }
  }
}

const fixedA = footprintOf({ x: 2, y: 2, width: 6, height: 5 }, 2);
const fixedB = footprintOf({ x: 6, y: 4, width: 8, height: 6 }, 3);
const footprintArb: fc.Arbitrary<RedactionFootprint> = fc.oneof(
  fc
    .record({
      x: fc.integer({ min: 0, max: W - 1 }),
      y: fc.integer({ min: 0, max: H - 1 }),
      width: fc.integer({ min: 0, max: 14 }),
      height: fc.integer({ min: 0, max: 10 }),
      margin: fc.integer({ min: 0, max: 8 }),
    })
    .map(({ x, y, width, height, margin }) =>
      footprintOf({ x, y, width: Math.min(width, W - x), height: Math.min(height, H - y) }, margin),
    ),
  fc.constantFrom(fixedA, fixedB),
);

type BoxEdit = { readonly roll: number; readonly index: number; readonly box: RedactionFootprint };

const boxEditArb: fc.Arbitrary<BoxEdit> = fc.record({
  roll: fc.integer({ min: 0, max: 9 }),
  index: fc.nat(),
  box: footprintArb,
});

function applyBoxEdit(
  boxes: readonly RedactionFootprint[],
  edit: BoxEdit,
): readonly RedactionFootprint[] {
  if (edit.roll < 4 || boxes.length === 0) return [...boxes, edit.box];
  if (edit.roll < 8) return boxes.with(edit.index % boxes.length, edit.box);
  return boxes.toSpliced(edit.index % boxes.length, 1);
}

const pinnedPicture: ImageLayer = {
  id: "a0",
  kind: "image",
  assetId: "asset",
  rect: { x: 0, y: 0, width: 0.02, height: 0.3469202819720177 },
  naturalWidth: 1,
  naturalHeight: 1,
  radius: 0,
};
const movedPicturePinned: ImageDocumentState = {
  ...createInitialImageState(),
  crop: { x: 0, y: 0, width: 0.01, height: 0.01 },
  annotations: [pinnedPicture],
  selectedAnnotationId: "a0",
};
const selectedPictureArb = stateArb.chain((s) =>
  layerArb("a0").map((layer) => ({ ...s, annotations: [layer], selectedAnnotationId: "a0" })),
);

// ---------------------------------------------------------------------------

function hexToRgb(hex: string): readonly number[] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

const blobArb: fc.Arbitrary<MeshBlob> = fc.record({
  x: unit,
  y: unit,
  rx: fc.double({ min: 0.01, max: 1.5, noNaN: true }),
  ry: fc.double({ min: 0.01, max: 1.5, noNaN: true }),
  color: hexArb,
  opacity: unit,
});

const boxSizeArb = fc.record({
  width: fc.integer({ min: 1, max: 4000 }),
  height: fc.integer({ min: 1, max: 4000 }),
});

const meshArb = fc.record({ base: hexArb, blobs: fc.array(blobArb, { maxLength: 5 }) });
const radialLayerPattern =
  /radial-gradient\(([\d.]+)% ([\d.]+)% at ([\d.]+)% ([\d.]+)%, rgba\((\d+), (\d+), (\d+),/g;
const rgbaPattern = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/;

export const laws = [
  law({
    id: "INV-ANN-01",
    claim: "point orientation and view mapping round-trip in every orientation and crop",
    arb: fc.tuple(pointArb, geometryArb),
    holds: ([p, g], check) => {
      check(closePoint(unorientPoint(orientPoint(p, g), g), p), "unorientPoint undoes orientPoint");
      check(closePoint(orientPoint(unorientPoint(p, g), g), p), "orientPoint undoes unorientPoint");
      check(
        closePoint(viewPointToSource(sourcePointToView(p, g), g), p),
        "viewPointToSource undoes sourcePointToView",
      );
      check(
        closePoint(sourcePointToView(viewPointToSource(p, g), g), p),
        "sourcePointToView undoes viewPointToSource",
      );
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-02",
    claim: "sourceRectToView is the bounding box of its corners mapped by sourcePointToView",
    arb: fc.tuple(sourceRectArb, geometryArb),
    holds: ([r, g]) => {
      const corners = [
        { x: r.x, y: r.y },
        { x: r.x + r.width, y: r.y },
        { x: r.x, y: r.y + r.height },
        { x: r.x + r.width, y: r.y + r.height },
      ].map((p) => sourcePointToView(p, g));
      const xs = corners.map((p) => p.x);
      const ys = corners.map((p) => p.y);
      const view = sourceRectToView(r, g);
      return (
        close(Math.min(...xs), view.x) &&
        close(Math.min(...ys), view.y) &&
        close(Math.max(...xs), view.x + view.width) &&
        close(Math.max(...ys), view.y + view.height)
      );
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-03",
    claim: "annotationToSource undoes annotationToView for every kind and keeps every other field",
    arb: fc.tuple(annotationArb("v"), geometryArb),
    holds: ([a, g], check) => {
      const view = annotationToView(deepFreeze(a), g);
      check.is(view.kind, a.kind);
      expectSameAnnotation(check, annotationToSource(view, g), a);
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-04",
    claim:
      "moveAnnotation shifts the view geometry by exactly the offset, and the opposite move undoes it",
    arb: fc.tuple(annotationArb("m"), geometryArb, delta, delta),
    holds: ([a, g, dx, dy], check) => {
      const moved = moveAnnotation({ annotation: deepFreeze(a), dx, dy, geometry: g });
      expectShifted(
        check,
        coords(annotationToView(a, g)),
        coords(annotationToView(moved, g)),
        shiftOf(a, dx, dy),
      );
      const back = moveAnnotation({ annotation: moved, dx: -dx, dy: -dy, geometry: g });
      expectSameAnnotation(check, back, a, 1e-8);
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-05",
    claim:
      "annotationSizeFromPixels is total, lands in the size range, is monotone and inverts annotationSizeToPixels",
    arb: fc.tuple(
      strokeKindArb,
      anyNumber,
      anyNumber,
      anyNumber,
      strokeSizeArb,
      fc.double({ min: 1, max: 1e5, noNaN: true }),
    ),
    holds: ([kind, pixels, more, longEdge, size, edge], check) => {
      const s = annotationSizeFromPixels({ pixels, kind, longEdge });
      check(s >= ANNOTATION_SIZE_MIN && s <= ANNOTATION_SIZE_MAX, "size within the range");
      if (!Number.isNaN(pixels) && !Number.isNaN(more)) {
        const lo = Math.min(pixels, more);
        const hi = Math.max(pixels, more);
        check(
          annotationSizeFromPixels({ pixels: lo, kind, longEdge }) <=
            annotationSizeFromPixels({ pixels: hi, kind, longEdge }),
          "monotone in the pixel value",
        );
      }
      const shown = annotationSizeToPixels({ size, kind, longEdge: edge });
      const back = annotationSizeFromPixels({ pixels: shown, kind, longEdge: edge });
      check(close(back, size, 1e-12), "inverts annotationSizeToPixels");
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-06",
    claim:
      "on images with a long edge of at least 50 px, every pixel value the size slider offers round-trips through the stored size",
    arb: fc.tuple(strokeKindArb, fc.integer({ min: 50, max: 20000 }), unit),
    holds: ([kind, longEdge, t], check) => expectSliderRoundTrips(check, kind, longEdge, t),
    numRuns: RUNS,
  }),
  counterexample<[StrokeKind, number, number]>({
    id: "CEX-ANN-01",
    claim: "every pixel value the size slider offers is one a size can draw",
    arb: fc.tuple(strokeKindArb, fc.integer({ min: 1, max: 20000 }), unit),
    holds: ([kind, longEdge, t], check) => expectSliderRoundTrips(check, kind, longEdge, t),
    pin: ["pen", 1, 0],
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-07",
    claim: "textAnnotationBox and textAnchorFromTopLeft are inverses in every orientation",
    arb: fc.tuple(textLayoutArb, pointArb),
    holds: ([l, p], check) => {
      const args = { ...l, measure: estimateTextWidth };
      const anchor = textAnchorFromTopLeft({ ...args, topLeft: p });
      const box = textAnnotationBox({ ...args, anchor });
      check(closePoint({ x: box.x, y: box.y }, p), "the box starts at the requested top-left");
      const fromAnchor = textAnnotationBox({ ...args, anchor: p });
      const again = textAnchorFromTopLeft({
        ...args,
        topLeft: { x: fromAnchor.x, y: fromAnchor.y },
      });
      check(closePoint(again, p), "the anchor comes back from the box's top-left");
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-08",
    claim:
      "a label anchored at the source's top-left corner sits in that view corner and stays inside the image when it fits",
    arb: labelLayoutArb,
    holds: (l, check) => {
      const geometry: ImageGeometry = { ...l.orientation, crop: FULL_RECT };
      const anchor = sourcePointToView({ x: 0, y: 0 }, geometry);
      const corner = textAnchorCorner(l.orientation);
      check.equal(anchor, { x: corner.right ? 1 : 0, y: corner.bottom ? 1 : 0 });
      const box = textAnnotationBox({ ...l, anchor, measure: estimateTextWidth });
      if (box.width > 1 || box.height > 1) return;
      const slack = 1e-12;
      check(box.x >= -slack && box.y >= -slack, "inside the top-left edges");
      check(
        box.x + box.width <= 1 + slack && box.y + box.height <= 1 + slack,
        "inside the bottom-right edges",
      );
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-09",
    claim:
      "every annotation is hit on its own geometry with no tolerance, and is the topmost hit when drawn last",
    arb: fc.tuple(annotationListArb, annotationArb("top"), contextArb),
    holds: ([others, a, context], check) => {
      const annotations = [...others, a];
      for (const point of ownPoints(a, context)) {
        check(
          hitsAnnotation({ annotation: a, point, context, tolerance: 0 }),
          "hit on its own point",
        );
        check.is(annotationAt({ annotations, point, context, tolerance: 0 }), a);
      }
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-10",
    claim:
      "with a tolerance up to 6 px, a hit is never farther than the tolerance outside annotationBounds",
    arb: fc.tuple(
      annotationArb("h"),
      contextArb,
      fc.double({ min: 0, max: 6, noNaN: true }),
      spotArb,
    ),
    pre: ([a, context, tolerance, spot]) =>
      hitsAnnotation({
        annotation: a,
        point: spotPoint(annotationBounds(a, context), spot),
        context,
        tolerance,
      }),
    holds: ([a, context, tolerance, spot], check) => {
      const b = annotationBounds(a, context);
      const point = spotPoint(b, spot);
      const outX = Math.max(b.x - point.x, point.x - (b.x + b.width), 0) * context.view.width;
      const outY = Math.max(b.y - point.y, point.y - (b.y + b.height), 0) * context.view.height;
      check(outX <= tolerance + 1e-6, "within the tolerance horizontally");
      check(outY <= tolerance + 1e-6, "within the tolerance vertically");
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-11",
    claim:
      "hit testing grows with the tolerance, and annotationAt returns the last annotation that hits",
    arb: fc.tuple(
      annotationListArb,
      contextArb,
      fc.nat(),
      jitterArb,
      jitterArb,
      hitToleranceArb,
      hitToleranceArb,
    ),
    holds: ([annotations, context, pick, jx, jy, t1, t2], check) => {
      const lo = Math.min(t1, t2);
      const hi = Math.max(t1, t2);
      const target = annotations[pick % Math.max(1, annotations.length)];
      const own = target === undefined ? undefined : ownPoints(target, context)[0];
      const point =
        own === undefined ? { x: 0.5 + jx, y: 0.5 + jy } : { x: own.x + jx, y: own.y + jy };
      const hitting = annotations.filter((annotation) => {
        const hitLo = hitsAnnotation({ annotation, point, context, tolerance: lo });
        if (hitLo) {
          check(
            hitsAnnotation({ annotation, point, context, tolerance: hi }),
            "a hit stays a hit at a larger tolerance",
          );
        }
        return hitLo;
      });
      check.is(
        annotationAt({ annotations, point, context, tolerance: lo }),
        hitting.at(-1) ?? null,
      );
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-12",
    claim:
      "a usable drawing stays usable on a larger view, and text is usable exactly when it has non-space text",
    arb: fc.tuple(annotationArb("u"), viewSizeArb, growthArb),
    holds: ([a, view, grow], check) => {
      const larger = { width: view.width + grow.width, height: view.height + grow.height };
      check(
        !isUsableAnnotation(a, view) || isUsableAnnotation(a, larger),
        "usable stays usable on a larger view",
      );
      if (a.kind === "text") check.is(isUsableAnnotation(a, view), a.text.trim() !== "");
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-13",
    claim:
      "removeImageAnnotation undoes addImageAnnotation of a new id, and a removal clears only its own selection",
    arb: fc.tuple(stateArb, annotationArb("new")),
    holds: ([s, a], check) => {
      deepFreeze(s);
      deepFreeze(a);
      const added = addImageAnnotation(s, a);
      check.is(added.selectedAnnotationId, "new");
      check(sameItems(added.annotations, [...s.annotations, a]), "the add appends");
      const ids = added.annotations.map((x) => x.id);
      check.is(new Set(ids).size, ids.length);
      const removed = removeImageAnnotation(added, "new");
      check(sameItems(removed.annotations, s.annotations), "the removal undoes the add");
      check.is(removed.selectedAnnotationId, null);
      for (const id of [...s.annotations.map((x) => x.id), "zz"]) {
        const out = removeImageAnnotation(s, id);
        check(
          sameItems(
            out.annotations,
            s.annotations.filter((x) => x.id !== id),
          ),
          "removes only " + id,
        );
        check.is(
          out.selectedAnnotationId,
          s.selectedAnnotationId === id ? null : s.selectedAnnotationId,
        );
      }
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-14",
    claim: "replaceImageAnnotation swaps only the entry with that id, in place, and is idempotent",
    arb: fc.tuple(stateArb, fc.nat(), annotationArb("x")),
    holds: ([s, pick, body], check) => {
      deepFreeze(s);
      const missing = replaceImageAnnotation(s, withId(body, "zz"));
      check(sameItems(missing.annotations, s.annotations), "an unknown id changes nothing");
      const index = pick % Math.max(1, s.annotations.length);
      const target = s.annotations[index];
      if (target === undefined) return;
      const replacement = withId(body, target.id);
      const out = replaceImageAnnotation(s, replacement);
      check.equal(
        out.annotations.map((x) => x.id),
        s.annotations.map((x) => x.id),
      );
      out.annotations.forEach((x, i) => check.is(x, i === index ? replacement : s.annotations[i]));
      const again = replaceImageAnnotation(out, replacement);
      check(sameItems(again.annotations, out.annotations), "idempotent");
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-15",
    claim:
      "applyAnnotationStyle sets the style, restyles only a selected drawing in select mode, and two patches equal their merge",
    arb: fc.tuple(stateArb, stylePatchArb, stylePatchArb),
    holds: ([s, p1, p2], check) => {
      deepFreeze(s);
      const out = applyAnnotationStyle(s, p1);
      check.equal(out.annotationStyle, { ...s.annotationStyle, ...p1 });
      s.annotations.forEach((a, i) => {
        const b = out.annotations[i];
        const restyled =
          s.tool === "select" && a.id === s.selectedAnnotationId && isStrokeAnnotation(a);
        if (restyled) check.equal(b, { ...a, ...p1 });
        else check.is(b, a);
      });
      check.equal(applyAnnotationStyle(out, p2), applyAnnotationStyle(s, { ...p1, ...p2 }));
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-16",
    claim:
      "only select mode keeps and shows the selection, so a drawing tool's style never restyles an existing drawing",
    arb: fc.tuple(stateArb, toolArb, stylePatchArb),
    holds: ([s, tool, patch], check) => {
      deepFreeze(s);
      const t = selectImageTool(s, tool);
      check.is(t.tool, tool);
      check.is(t.selectedAnnotationId, tool === "select" ? s.selectedAnnotationId : null);
      const shown = selectedAnnotation(t);
      if (tool !== "select") {
        check.is(shown, null);
        check.is(applyAnnotationStyle(t, patch).annotations, t.annotations);
        return;
      }
      check.is(shown, s.annotations.find((a) => a.id === s.selectedAnnotationId) ?? null);
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-17",
    claim:
      "bring forward and send backward permute the list, undo each other, and annotationOrder says when they move",
    arb: fc.tuple(stateArb, fc.nat()),
    holds: ([s, pick], check) => {
      deepFreeze(s);
      check.is(bringAnnotationForward(s, "zz"), s);
      check.is(sendAnnotationBackward(s, "zz"), s);
      const target = s.annotations[pick % Math.max(1, s.annotations.length)];
      if (target === undefined) return;
      const order = annotationOrder(s, target.id);
      const up = bringAnnotationForward(s, target.id);
      const down = sendAnnotationBackward(s, target.id);
      check.is(up === s, order.atFront);
      check.is(down === s, order.atBack);
      for (const moved of [up, down]) {
        check.is(moved.annotations.length, s.annotations.length);
        check.equal(new Set(moved.annotations), new Set(s.annotations));
      }
      if (!order.atFront) {
        check.is(up.annotations.indexOf(target), s.annotations.indexOf(target) + 1);
        const back = sendAnnotationBackward(up, target.id);
        check(sameItems(back.annotations, s.annotations), "send backward undoes bring forward");
      }
      if (!order.atBack) {
        const back = bringAnnotationForward(down, target.id);
        check(sameItems(back.annotations, s.annotations), "bring forward undoes send backward");
      }
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-ANN-18",
    claim:
      "duplicateImageAnnotation puts a shifted copy with the new id right above the original and selects it",
    arb: fc.tuple(stateArb, fc.nat(), pointArb),
    holds: ([s, pick, offset], check) => {
      deepFreeze(s);
      check.is(duplicateImageAnnotation({ state: s, id: "zz", newId: "copy", offset }), s);
      const index = pick % Math.max(1, s.annotations.length);
      const original = s.annotations[index];
      if (original === undefined) return;
      const out = duplicateImageAnnotation({
        state: s,
        id: original.id,
        newId: "copy",
        offset,
      });
      check.is(out.annotations.length, s.annotations.length + 1);
      const copy = out.annotations[index + 1];
      if (copy === undefined) {
        check(false, "copy missing");
        return;
      }
      check.is(copy.id, "copy");
      check.is(out.selectedAnnotationId, "copy");
      check(sameItems(out.annotations.toSpliced(index + 1, 1), s.annotations), "the rest is kept");
      expectShifted(
        check,
        coords(annotationToView(original, s)),
        coords(annotationToView(copy, s)),
        shiftOf(original, offset.x, offset.y),
      );
      check.equal(nonGeometry(copy), nonGeometry(withId(original, "copy")));
      check(
        sameItems(removeImageAnnotation(out, "copy").annotations, s.annotations),
        "removing the copy restores the list",
      );
    },
    numRuns: RUNS,
  }),
  counterexample({
    id: "CEX-ANN-02",
    claim: "restyling that changes no drawing makes no undo step",
    arb: fc.tuple(stateArb, stylePatchArb),
    holds: ([s, patch], check) => {
      const next = commitImageState(createHistory(s), applyAnnotationStyle(s, patch));
      const drawingsChanged = !isDeepStrictEqual(next.present.annotations, s.annotations);
      check.is(next.past.length, drawingsChanged ? 1 : 0);
    },
    pin: [restylePinned, {}],
    numRuns: RUNS,
  }),
  law({
    id: "INV-LAYER-01",
    claim: "unionRects holds every rect, touches the extreme edges and ignores order and repeats",
    arb: fc.tuple(looseRect, fc.array(looseRect, { maxLength: 6 }), fc.nat()),
    holds: ([first, rest, k], check) => {
      const all = [first, ...rest];
      const u = unionRects(first, ...rest);
      const slack = 1e-9;
      for (const r of all) {
        check(r.x >= u.x - slack && r.y >= u.y - slack, "inside the left and top edges");
        check(r.x + r.width <= u.x + u.width + slack, "inside the right edge");
        check(r.y + r.height <= u.y + u.height + slack, "inside the bottom edge");
      }
      check(all.some((r) => r.x === u.x) && all.some((r) => r.y === u.y), "touches left and top");
      check(
        all.some((r) => close(r.x + r.width, u.x + u.width)),
        "touches the right edge",
      );
      check(
        all.some((r) => close(r.y + r.height, u.y + u.height)),
        "touches the bottom edge",
      );
      const shift = k % all.length;
      const [head, ...tail] = [...all.slice(shift), ...all.slice(0, shift)];
      if (head === undefined) {
        check(false, "empty");
        return;
      }
      check(closeRect(unionRects(head, ...tail), u), "ignores order");
      check(closeRect(unionRects(u, ...all), u), "ignores repeats");
      check(closeRect(unionRects(first), first), "a single rect is its own union");
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-LAYER-02",
    claim:
      "imageCompositionBounds holds the base within the reach, ignores drawings, and is the base exactly when no layer sticks out",
    arb: fc.tuple(annotationListArb, geometryArb),
    holds: ([annotations, g], check) => {
      deepFreeze(annotations);
      const b = imageCompositionBounds(annotations, g);
      const slack = 1e-12;
      check(b.x <= 0 && b.y <= 0, "holds the base's top-left");
      check(
        b.x + b.width >= 1 - slack && b.y + b.height >= 1 - slack,
        "holds the base's bottom-right",
      );
      check(b.x >= -COMPOSITION_REACH && b.y >= -COMPOSITION_REACH, "within the reach top-left");
      check(b.x + b.width <= 1 + COMPOSITION_REACH, "within the reach on the right");
      check(b.y + b.height <= 1 + COMPOSITION_REACH, "within the reach at the bottom");
      check.equal(imageCompositionBounds(imageLayers(annotations), g), b);
      const onBase = imageLayers(annotations).every((layer) => {
        const r = sourceRectToView(layer.rect, g);
        return r.x >= 0 && r.y >= 0 && r.x + r.width <= 1 && r.y + r.height <= 1;
      });
      check.is(isExpandedComposition(b), !onBase);
      if (onBase) check(closeRect(b, BASE_VIEW_RECT, 0), "the bounds are the base");
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-LAYER-03",
    claim:
      "compositionPieces are the base then each image layer in paint order, and the bounds are the tightest box holding them within the reach",
    arb: fc.tuple(annotationListArb, geometryArb),
    holds: ([annotations, g], check) => {
      const pieces = compositionPieces(annotations, g);
      const layers = annotations.filter(isImageLayer);
      check.equal(pieces[0], { rect: BASE_VIEW_RECT, radius: null });
      check.equal(
        pieces.slice(1),
        layers.map((l) => ({ rect: sourceRectToView(l.rect, g), radius: l.radius })),
      );
      const b = imageCompositionBounds(annotations, g);
      const lo = -COMPOSITION_REACH;
      const hi = 1 + COMPOSITION_REACH;
      const slack = 1e-9;
      for (const { rect: r } of pieces) {
        check(
          Math.max(r.x, lo) >= b.x - slack && Math.max(r.y, lo) >= b.y - slack,
          "piece inside the bounds' top-left",
        );
        check(Math.min(r.x + r.width, hi) <= b.x + b.width + slack, "piece inside on the right");
        check(Math.min(r.y + r.height, hi) <= b.y + b.height + slack, "piece inside at the bottom");
      }
      const rects = pieces.map((p) => p.rect);
      const right = b.x + b.width;
      const bottom = b.y + b.height;
      check(
        [lo, ...rects.map((r) => r.x)].some((x) => close(x, b.x)),
        "tight on the left",
      );
      check(
        [lo, ...rects.map((r) => r.y)].some((y) => close(y, b.y)),
        "tight at the top",
      );
      check(
        [hi, ...rects.map((r) => r.x + r.width)].some((x) => close(x, right)),
        "tight on the right",
      );
      check(
        [hi, ...rects.map((r) => r.y + r.height)].some((y) => close(y, bottom)),
        "tight at the bottom",
      );
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-LAYER-04",
    claim:
      "imageLayerPlacement keeps a layer no bigger than the reach wholly inside it, and right of everything when that fits",
    arb: fc.tuple(
      reachBoundsArb,
      fc.array(fractionArb, { maxLength: 6 }),
      fc.option(fc.nat(), { nil: null }),
      fc.record({ width: sideArb, height: sideArb }),
    ),
    holds: ([bounds, fractions, lastIndex, size], check) => {
      const pieces = [
        BASE_VIEW_RECT,
        ...fractions.map(({ u, v, w, h }) => {
          const x = bounds.x + u * bounds.width;
          const y = bounds.y + v * bounds.height;
          return {
            x,
            y,
            width: w * (bounds.x + bounds.width - x),
            height: h * (bounds.y + bounds.height - y),
          };
        }),
      ];
      const last = lastIndex === null ? null : (pieces[lastIndex % pieces.length] ?? null);
      const r = imageLayerPlacement({ bounds, pieces, last, size });
      check.is(r.width, size.width);
      check.is(r.height, size.height);
      const eps = 1e-9;
      check(r.x >= reachLo - eps && r.y >= reachLo - eps, "inside the reach top-left");
      check(
        r.x + r.width <= reachHi + eps && r.y + r.height <= reachHi + eps,
        "inside the reach bottom-right",
      );
      const rightX = bounds.x + bounds.width + 0.04;
      if (rightX + size.width <= reachHi && bounds.y + size.height <= reachHi) {
        check.is(r.x, rightX);
        check.is(r.y, bounds.y);
      }
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-LAYER-05",
    claim:
      "placed pictures are appended and selected, never clipped, never bigger than the base, and keep their shape on screen",
    arb: fc.tuple(stateArb, anySourceArb, fc.array(naturalArb, { minLength: 1, maxLength: 5 })),
    holds: ([s, source, naturals], check) => {
      let state = deepFreeze(s);
      naturals.forEach((size, i) => {
        const id = "p" + String(i);
        const assetId = "asset" + String(i);
        const next = placeImageLayer({ state, source, natural: size, id, assetId });
        check.is(next.tool, "select");
        check.is(next.selectedAnnotationId, id);
        check(sameItems(next.annotations.slice(0, -1), state.annotations), "appended");
        const layer = next.annotations.at(-1);
        if (layer === undefined || layer.kind !== "image") {
          check(false, "no layer placed");
          return;
        }
        check.equal(
          [layer.id, layer.assetId, layer.naturalWidth, layer.naturalHeight, layer.radius],
          [id, assetId, size.width, size.height, 0],
        );
        const view = sourceRectToView(layer.rect, next);
        const b = imageCompositionBounds(next.annotations, next);
        const eps = 1e-7;
        check(view.x >= b.x - eps && view.y >= b.y - eps, "not clipped at the top-left");
        check(view.x + view.width <= b.x + b.width + eps, "not clipped on the right");
        check(view.y + view.height <= b.y + b.height + eps, "not clipped at the bottom");
        const crop = croppedPixelSize(source, next);
        const shownWidth = view.width * crop.width;
        const shownHeight = view.height * crop.height;
        const quarter = next.rotation === 90 || next.rotation === 270;
        const aspect = quarter ? size.height / size.width : size.width / size.height;
        check(close(shownWidth / shownHeight, aspect, 1e-7), "keeps its shape on screen");
        check(
          Math.max(shownWidth, shownHeight) <= Math.max(crop.width, crop.height) * (1 + 1e-9),
          "no bigger than the base",
        );
        state = deepFreeze(next);
      });
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-LAYER-06",
    claim: "cropImageLayer keeps the kept pixels where they were on the canvas, at the same scale",
    arb: fc.tuple(layerWithCrop, cropArb),
    holds: ([layer, crop], check) => {
      deepFreeze(layer);
      const out = cropImageLayer(layer, crop);
      const before = imageLayerCrop(layer);
      const after = imageLayerCrop(out);
      const kx = layer.rect.width / before.width;
      const ky = layer.rect.height / before.height;
      check(close(out.rect.width / after.width, kx), "same horizontal scale");
      check(close(out.rect.height / after.height, ky), "same vertical scale");
      for (const u of [after.x, after.x + after.width]) {
        const was = layer.rect.x + (u - before.x) * kx;
        const now = out.rect.x + (u - after.x) * (out.rect.width / after.width);
        check(close(was, now), "kept column stays put");
      }
      for (const v of [after.y, after.y + after.height]) {
        const was = layer.rect.y + (v - before.y) * ky;
        const now = out.rect.y + (v - after.y) * (out.rect.height / after.height);
        check(close(was, now), "kept row stays put");
      }
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-LAYER-07",
    claim:
      "layer crops don't depend on the path: cropping twice equals cropping once, and the whole picture restores the rect",
    arb: fc.tuple(layerWithCrop, cropArb, cropArb),
    holds: ([layer, c, d], check) => {
      const twice = cropImageLayer(cropImageLayer(layer, c), d);
      const once = cropImageLayer(layer, d);
      check.equal(twice.crop, once.crop);
      check(closeRect(twice.rect, once.rect), "same rect either way");
      const restored = cropImageLayer(cropImageLayer(layer, c), imageLayerCrop(layer));
      check(closeRect(restored.rect, layer.rect), "the original crop restores the rect");
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-LAYER-08",
    claim:
      "cropImageLayer is total: any crop, NaN and infinities included, is stored clamped with a finite rect, and reapplying it changes nothing",
    arb: fc.tuple(layerWithCrop, rawCropArb),
    holds: ([layer, raw], check) => {
      const out = cropImageLayer(layer, raw);
      check.equal(out.crop, clampNormalizedRect(raw));
      check(Object.values(out.rect).every(Number.isFinite), "finite rect");
      const again = cropImageLayer(out, raw);
      check.equal(again.crop, out.crop);
      check(closeRect(again.rect, out.rect), "reapplying changes nothing");
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-LAYER-09",
    claim:
      "setImageLayerCrop crops only the named image layer and returns the very same state otherwise",
    arb: fc.tuple(stateArb, fc.constantFrom("a0", "a1", "a2", "a3", "zz"), cropArb),
    holds: ([s, id, crop], check) => {
      deepFreeze(s);
      const out = setImageLayerCrop({ state: s, id, crop });
      const target = s.annotations.find((a) => a.id === id);
      if (target === undefined || target.kind !== "image") {
        check.is(out, s);
        return;
      }
      s.annotations.forEach((a, i) => {
        if (a === target) check.equal(out.annotations[i], cropImageLayer(target, crop));
        else check.is(out.annotations[i], a);
      });
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-LAYER-10",
    claim:
      "imageLayerCropPixels gives whole pixels within the picture, the picture's size uncropped, and never more for a smaller crop",
    arb: fc.tuple(layerWithCrop, cropArb, unit, unit),
    holds: ([layer, crop, tw, th], check) => {
      check.equal(imageLayerCropPixels(layer, FULL_RECT), {
        width: layer.naturalWidth,
        height: layer.naturalHeight,
      });
      const px = imageLayerCropPixels(layer, crop);
      check(Number.isInteger(px.width) && Number.isInteger(px.height), "whole pixels");
      check(px.width >= 1 && px.width <= layer.naturalWidth, "width within the picture");
      check(px.height >= 1 && px.height <= layer.naturalHeight, "height within the picture");
      const inner = { ...crop, width: crop.width * tw, height: crop.height * th };
      const smaller = imageLayerCropPixels(layer, inner);
      check(
        smaller.width <= px.width && smaller.height <= px.height,
        "never more for a smaller crop",
      );
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-LAYER-11",
    claim:
      "resizeBox keeps the opposite corner fixed and the sides at least the minimum, keeps the shape when asked, and a free drag moves the corner by the drag",
    arb: fc.tuple(
      boxArb,
      cornerArb,
      delta,
      delta,
      viewSizeArb,
      fc.boolean(),
      fc.integer({ min: 1, max: 40 }),
    ),
    holds: ([box, corner, dx, dy, view, keepAspect, minPixels], check) => {
      const r = resizeBox({ box, corner, dx, dy, view, keepAspect, minPixels });
      check(
        closePoint(oppositeCorner(r, corner), oppositeCorner(box, corner)),
        "opposite corner fixed",
      );
      check(r.width * view.width >= minPixels - 1e-6, "width at least the minimum");
      check(r.height * view.height >= minPixels - 1e-6, "height at least the minimum");
      if (keepAspect) check(close(r.width / r.height, box.width / box.height), "keeps the shape");
      if (box.width * view.width >= minPixels && box.height * view.height >= minPixels) {
        const still = resizeBox({ box, corner, dx: 0, dy: 0, view, keepAspect, minPixels });
        check(closeRect(still, box), "a zero drag changes nothing");
      }
      if (keepAspect) return;
      const { east, south } = cornerSides(corner);
      const was = draggedCorner(box, corner);
      const now = draggedCorner(r, corner);
      if ((box.width + (east ? dx : -dx)) * view.width >= minPixels) {
        check(close(now.x, was.x + dx), "the corner moves by dx");
      }
      if ((box.height + (south ? dy : -dy)) * view.height >= minPixels) {
        check(close(now.y, was.y + dy), "the corner moves by dy");
      }
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-LAYER-12",
    claim:
      "resizeAnnotation keeps the corner opposite the handle fixed for boxes, strokes, pictures and text, and text keeps its shape and size range",
    arb: fc.tuple(resizableArb, contextArb, cornerArb, delta, delta, fc.boolean()),
    pre: ([a, context]) => {
      const before = annotationShapeBounds(a, context);
      return before.width > 1e-6 && before.height > 1e-6;
    },
    holds: ([a, context, corner, dx, dy, keepAspect], check) => {
      const before = annotationShapeBounds(a, context);
      const out = resizeAnnotation({
        annotation: deepFreeze(a),
        handle: corner,
        dx,
        dy,
        context,
        keepAspect,
      });
      check.is(out.kind, a.kind);
      check.is(out.id, a.id);
      const after = annotationShapeBounds(out, context);
      const fixed = oppositeCorner(after, corner);
      check(closePoint(fixed, oppositeCorner(before, corner), 1e-7), "opposite corner fixed");
      if (out.kind !== "text") return;
      check(out.size >= ANNOTATION_SIZE_MIN && out.size <= ANNOTATION_SIZE_MAX, "size in range");
      check(
        close(after.width / after.height, before.width / before.height, 1e-7),
        "keeps its shape",
      );
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-LAYER-13",
    claim:
      "dragging an arrow end moves only that end by the drag, and a handle the annotation lacks changes nothing",
    arb: fc.tuple(
      arrowArb,
      annotationArb("other").filter((a) => a.kind !== "arrow"),
      contextArb,
      fc.constantFrom("from" as const, "to" as const),
      cornerArb,
      delta,
      delta,
    ),
    holds: ([arrow, other, context, end, corner, dx, dy], check) => {
      const args = { dx, dy, context, keepAspect: false };
      const out = resizeAnnotation({ ...args, annotation: arrow, handle: end });
      if (out.kind !== "arrow") {
        check(false, "kind changed");
        return;
      }
      const v0 = annotationToView(arrow, context.geometry);
      const v1 = annotationToView(out, context.geometry);
      const moved = end === "from" ? v1.from : v1.to;
      const kept = end === "from" ? v1.to : v1.from;
      const was = end === "from" ? v0.from : v0.to;
      const still = end === "from" ? v0.to : v0.from;
      check(closePoint(moved, { x: was.x + dx, y: was.y + dy }, 1e-8), "the dragged end moves");
      check(closePoint(kept, still, 1e-8), "the other end stays");
      check.is(resizeAnnotation({ ...args, annotation: arrow, handle: corner }), arrow);
      check.is(resizeAnnotation({ ...args, annotation: other, handle: end }), other);
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-DOC-01",
    claim:
      "imageDocumentChanged ignores view fields and copied values, sees every document edit, and is symmetric",
    arb: fc.tuple(docArb, viewPatchArb, docEditArb),
    holds: ([s, patch, edit], check) => {
      check(!imageDocumentChanged(s, s), "a state is unchanged from itself");
      check(!imageDocumentChanged(s, { ...s, ...patch }), "view fields are ignored");
      const copied = { ...s, frame: { ...s.frame }, crop: { ...s.crop } };
      check(!imageDocumentChanged(s, copied), "copied values are ignored");
      const next = applyDocEdit(s, edit);
      if (next === null) return;
      check(imageDocumentChanged(s, next), "a document edit is seen");
      check(imageDocumentChanged(next, s), "symmetric");
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-DOC-02",
    claim:
      "commitImageState changes the present in place for view edits and pushes exactly one undo step for document edits",
    arb: fc.tuple(docArb, viewPatchArb, docEditArb),
    holds: ([s, patch, edit], check) => {
      const history: ImageHistory = deepFreeze({
        past: [],
        present: s,
        future: [createInitialImageState()],
      });
      check.is(commitImageState(history, s), history);
      const viewed = { ...s, ...patch };
      const v = commitImageState(history, viewed);
      check.is(v.present, viewed);
      check.is(v.past, history.past);
      check.is(v.future, history.future);
      const next = applyDocEdit(s, edit);
      if (next === null) return;
      const d = commitImageState(history, next);
      check.is(d.present, next);
      check.is(d.past.length, 1);
      check.is(d.past[0], s);
      check.equal(d.future, []);
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-DOC-03",
    claim:
      "undo and redo restore the document fields, carry the tool and styles over, and never leave a dangling selection",
    arb: fc.tuple(docArb, sessionArb),
    holds: ([start, ops], check) => {
      let history: ImageHistory = createHistory(deepFreeze(start));
      ops.forEach((op, index) => {
        const next = stepSession(history, op, index);
        if (op.kind === "undo" || op.kind === "redo") {
          const target = op.kind === "undo" ? history.past.at(-1) : history.future[0];
          if (target !== undefined) {
            check.equal(docFields(next.present), docFields(target));
            check.equal(carriedView(next.present), carriedView(history.present));
            const { selectedAnnotationId: a, selectedRedactionId: r } = history.present;
            const keepA = a !== null && next.present.annotations.some((x) => x.id === a);
            const keepR = r !== null && next.present.redactions.some((x) => x.id === r);
            check.is(next.present.selectedAnnotationId, keepA ? a : null);
            check.is(next.present.selectedRedactionId, keepR ? r : null);
          }
        }
        history = next;
      });
      return true;
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-DOC-04",
    claim:
      "after any session, redo undoes undo, and undoing everything then redoing everything returns to the first and the newest document",
    arb: fc.tuple(docArb, sessionArb),
    holds: ([start, ops], check) => {
      let history: ImageHistory = createHistory(start);
      ops.forEach((op, index) => {
        history = stepSession(history, op, index);
        if (canUndo(history)) {
          check.equal(
            docFields(redoImageState(undoImageState(history)).present),
            docFields(history.present),
          );
        }
      });
      let walked = history;
      while (canRedo(walked)) walked = redoImageState(walked);
      const tip = docFields(walked.present);
      while (canUndo(walked)) walked = undoImageState(walked);
      check.equal(docFields(walked.present), docFields(start));
      while (canRedo(walked)) walked = redoImageState(walked);
      check.equal(docFields(walked.present), tip);
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-DOC-05",
    claim: "undo and redo return the same history exactly when there is nothing to undo or redo",
    arb: fc.tuple(docArb, sessionArb),
    holds: ([start, ops], check) => {
      const checkSteady = (history: ImageHistory): void => {
        check.is(undoImageState(history) === history, !canUndo(history));
        check.is(redoImageState(history) === history, !canRedo(history));
      };
      let history: ImageHistory = createHistory(start);
      ops.forEach((op, index) => {
        checkSteady(history);
        history = stepSession(history, op, index);
      });
      checkSteady(history);
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-DOC-06",
    claim:
      "createImageDocument is total and differs from the initial state only in a frame sized into range",
    arb: fc.record({ width: anyNumber, height: anyNumber }),
    holds: (size, check) => {
      const doc = createImageDocument(size);
      const { padding, radius } = doc.frame;
      check(Number.isInteger(padding) && padding >= 24 && padding <= 400, "padding in range");
      check(Number.isInteger(radius) && radius >= 8 && radius <= 120, "radius in range");
      const initial = createInitialImageState();
      check.equal(
        { ...doc, frame: { ...doc.frame, padding: 0, radius: 0 } },
        {
          ...initial,
          frame: { ...initial.frame, padding: 0, radius: 0 },
        },
      );
      const history = createImageHistory(size);
      check(!(canUndo(history) || canRedo(history)), "a new history has no steps");
      check.equal(history.present, doc);
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-DOC-07",
    claim:
      "applyRedactionStyle sets the style, restyles only the selected box, and leaves the boxes alone with nothing selected",
    arb: fc.tuple(docArb, redactionStyleArb),
    holds: ([s, style], check) => {
      deepFreeze(s);
      const out = applyRedactionStyle(s, style);
      check.is(out.redactionStyle, style);
      if (s.selectedRedactionId === null) {
        check.is(out.redactions, s.redactions);
        check.is(commitImageState(createHistory(s), out).past.length, 0);
      }
      s.redactions.forEach((box, i) => {
        if (box.id === s.selectedRedactionId) {
          check.equal(out.redactions[i], { ...box, style });
        } else {
          check.is(out.redactions[i], box);
        }
      });
      check.equal(applyRedactionStyle(out, style), out);
    },
    numRuns: RUNS,
  }),
  counterexample<[ImageDocumentState, RedactionStyle]>({
    id: "CEX-DOC-01",
    claim: "applying the selected box's own redaction style makes no undo step",
    arb: fc.tuple(docArb, redactionStyleArb),
    holds: ([s, style], check) => {
      const next = commitImageState(createHistory(s), applyRedactionStyle(s, style));
      const boxesChanged = !isDeepStrictEqual(next.present.redactions, s.redactions);
      check.is(next.past.length, boxesChanged ? 1 : 0);
    },
    pin: [redactionPinned, "blackout"],
    numRuns: RUNS,
  }),
  law({
    id: "INV-DOC-08",
    claim:
      "enterFrameTool turns the frame on only on the first visit, is idempotent, and later visits make no undo step",
    arb: fc.tuple(docArb, fc.boolean()),
    holds: ([s, first], check) => {
      deepFreeze(s);
      const out = enterFrameTool(s, first);
      check.is(out.tool, "frame");
      check.is(out.frame.enabled, s.frame.enabled || first);
      if (!first || s.frame.enabled) check.is(out.frame, s.frame);
      check.equal(enterFrameTool(out, first), out);
      const steps = commitImageState(createHistory(s), out).past.length;
      check.is(steps, first && !s.frame.enabled ? 1 : 0);
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-DOC-09",
    claim:
      "quarter turns and rotations convert both ways, add like angles, repeat every four turns, and any number maps to a rotation",
    arb: fc.tuple(rotationArb, rotationArb, fc.integer({ min: -1000, max: 1000 }), anyNumber),
    holds: ([a, b, k, x], check) => {
      check.is(rotationFromQuarterTurns(quarterTurns(a)), a);
      check.is(rotationFromQuarterTurns(quarterTurns(a) + quarterTurns(b)), (a + b) % 360);
      check.is(rotationFromQuarterTurns(k + 4), rotationFromQuarterTurns(k));
      check.is(rotationFromQuarterTurns(-k), (360 - rotationFromQuarterTurns(k)) % 360);
      const any = rotationFromQuarterTurns(x);
      check(ROTATIONS.includes(any), "maps to a rotation");
      if (!Number.isFinite(x)) check.is(any, 0);
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-REPAINT-01",
    claim:
      "annotationListChange only claims what is true, and finds a single append or replacement",
    arb: fc.tuple(
      annotationListArb,
      annotationArb("fresh"),
      fc.array(fc.nat({ max: 8 }), { maxLength: 7 }),
      fc.constantFrom("copy" as const, "append" as const, "replace" as const, "any" as const),
      fc.nat(),
    ),
    holds: ([base, fresh, picks, mode, at], check) => {
      const pool = [...base, fresh];
      const after =
        mode === "copy"
          ? [...base]
          : mode === "append"
            ? [...base, fresh]
            : mode === "replace"
              ? base.length === 0
                ? [fresh]
                : base.with(at % base.length, fresh)
              : picks.map((p) => pool[p % pool.length] ?? fresh);
      const change = annotationListChange(base, after);
      const sameLength = after.length === base.length;
      const differing = sameLength ? base.flatMap((a, i) => (a === after[i] ? [] : [i])) : [];
      const isSame = sameLength && differing.length === 0;
      const isAppend = after.length === base.length + 1 && base.every((a, i) => after[i] === a);
      const isReplace = sameLength && differing.length === 1;
      switch (change.kind) {
        case "same":
          check(isSame, "same only when nothing differs");
          break;
        case "appended":
          check(isAppend && change.index === base.length, "appended only for an append");
          break;
        case "replaced":
          check(isReplace && differing[0] === change.index, "replaced only for one replacement");
          break;
        case "other":
          check(!(isSame || isAppend || isReplace), "other only when no single edit fits");
          break;
        default: {
          const _exhaustive: never = change;
          return _exhaustive;
        }
      }
      if (mode === "copy") check.is(change.kind, "same");
      if (mode === "append") check.equal(change, { kind: "appended", index: base.length });
      if (mode === "replace" && base.length > 0) {
        check.equal(change, { kind: "replaced", index: at % base.length });
      }
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-REPAINT-02",
    claim:
      "annotationChangeRegion bounds every pixel a single change can reach, pictures over redactions included",
    arb: fc.tuple(fc.array(toyItemArb, { maxLength: 7 }), toyEditArb, fc.boolean()),
    holds: ([items, edit, redacted], check) => {
      const { before, after, footprints, tags } = toyScene(items, edit);
      const repaint = annotationChangeRegion({
        before,
        after,
        footprint: (annotation) => footprints.get(annotation) ?? null,
        redacted,
      });
      if (repaint.kind === "full") return true;
      const a = paint({ annotations: before, footprints, tags, redacted });
      const b = paint({ annotations: after, footprints, tags, redacted });
      for (let i = 0; i < a.length; i += 1) {
        if (a[i] === b[i]) continue;
        const x = i % SIZE;
        const y = Math.floor(i / SIZE);
        const label = "pixel " + String(x) + "," + String(y) + " changed";
        check.is(repaint.kind, "region", label);
        if (repaint.kind !== "region") return false;
        const r = repaint.rect;
        check(x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height, label);
      }
      return true;
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-REPAINT-03",
    claim:
      "the region without redactions lies inside the region with them, and a full repaint means the list change was not one edit",
    arb: fc.tuple(fc.array(toyItemArb, { maxLength: 7 }), toyEditArb),
    holds: ([items, edit], check) => {
      const { before, after, footprints } = toyScene(items, edit);
      const footprint = (annotation: ImageAnnotation) => footprints.get(annotation) ?? null;
      const plain = annotationChangeRegion({ before, after, footprint, redacted: false });
      const redacted = annotationChangeRegion({ before, after, footprint, redacted: true });
      check.is(plain.kind, redacted.kind);
      check.is(plain.kind === "full", annotationListChange(before, after).kind === "other");
      if (plain.kind !== "region" || redacted.kind !== "region") return;
      const p = plain.rect;
      const r = redacted.rect;
      check(p.x >= r.x && p.y >= r.y, "inside at the top-left");
      check(
        p.x + p.width <= r.x + r.width && p.y + p.height <= r.y + r.height,
        "inside at the bottom-right",
      );
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-REPAINT-04",
    claim:
      "sameAnnotationControls is reflexive and symmetric, holds across moves of anything but a selected picture, and tells apart tool, transparency, order and the selected drawing's color",
    arb: fc.tuple(stateArb, fc.nat(), delta, delta, toolArb, colorArb),
    holds: ([s, pick, dx, dy, tool, color], check) => {
      check(sameAnnotationControls(s, { ...s }), "reflexive");
      if (tool !== s.tool)
        check(!sameAnnotationControls(s, { ...s, tool }), "tells apart the tool");
      check(
        !sameAnnotationControls(s, { ...s, transparent: !s.transparent }),
        "tells apart transparency",
      );
      const index = pick % Math.max(1, s.annotations.length);
      const target = s.annotations[index];
      if (target === undefined) return;
      const moved = replaceImageAnnotation(
        s,
        moveAnnotation({ annotation: target, dx, dy, geometry: s }),
      );
      if (!(isImageLayer(target) && target.id === s.selectedAnnotationId)) {
        check(sameAnnotationControls(s, moved), "holds across a move");
        check(sameAnnotationControls(moved, s), "symmetric across a move");
      }
      const otherIndex = (index + 1) % s.annotations.length;
      const other = s.annotations[otherIndex];
      if (other !== undefined && otherIndex !== index) {
        const swapped = {
          ...s,
          annotations: s.annotations.with(index, other).with(otherIndex, target),
        };
        check(!sameAnnotationControls(s, swapped), "tells apart the order");
      }
      if (isStrokeAnnotation(target) && target.color !== color) {
        const selected = { ...s, selectedAnnotationId: target.id };
        const recolored = replaceImageAnnotation(selected, { ...target, color });
        check(!sameAnnotationControls(selected, recolored), "tells apart the selected color");
      }
    },
    numRuns: RUNS,
  }),
  counterexample<[ImageDocumentState, number, number]>({
    id: "CEX-REPAINT-01",
    claim: "moving the selected picture keeps sameAnnotationControls true",
    arb: fc.tuple(selectedPictureArb, delta, delta),
    holds: ([s, dx, dy], check) => {
      const [layer] = s.annotations;
      if (layer === undefined) {
        check(false, "no picture");
        return;
      }
      const moved = replaceImageAnnotation(
        s,
        moveAnnotation({ annotation: layer, dx, dy, geometry: s }),
      );
      check(sameAnnotationControls(s, moved), "the controls stay the same");
    },
    pin: [movedPicturePinned, 0, 0],
    numRuns: RUNS,
  }),
  law({
    id: "INV-REPAINT-05",
    claim:
      "following planRedactionRepaint over any edit sequence gives the pixels of a full render",
    arb: fc.array(boxEditArb, { maxLength: 12 }),
    holds: (edits, check) => {
      let boxes: readonly RedactionFootprint[] = [];
      let grid: readonly number[] = fullRender(boxes);
      for (const edit of edits) {
        const next = applyBoxEdit(boxes, edit);
        grid = repaintBoxes(grid, deepFreeze(boxes), deepFreeze(next));
        boxes = next;
        check.equal(grid, fullRender(boxes));
      }
      return true;
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-REPAINT-06",
    claim:
      "the plan is none exactly when the boxes read the same, and a partial plan re-runs in-range boxes in order, an added box included, over rects boxes wrote",
    arb: fc.tuple(fc.array(footprintArb, { maxLength: 8 }), boxEditArb),
    holds: ([previous, edit], check) => {
      const next = applyBoxEdit(previous, edit);
      const plan = planRedactionRepaint({ previous, next });
      const keysEqual = isDeepStrictEqual(
        previous.map((b) => b.key),
        next.map((b) => b.key),
      );
      check.is(plan.kind === "none", keysEqual);
      check.is(planRedactionRepaint({ previous, next: previous }).kind, "none");
      if (plan.kind !== "partial") return;
      plan.reapply.forEach((index, i) => {
        check(index >= 0 && index < next.length, "reapplied index in range");
        if (i > 0) check(index > (plan.reapply[i - 1] ?? -1), "reapplied in order");
      });
      const writes = [...previous, ...next].map((b) => b.write);
      for (const rect of plan.region) {
        check(
          writes.some((w) => isDeepStrictEqual(w, rect)),
          "region rect is one a box wrote",
        );
      }
      const appended =
        next.length === previous.length + 1 && !previous.some((b) => b.key === edit.box.key);
      if (appended) check(plan.reapply.includes(next.length - 1), "the added box is reapplied");
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-REPAINT-07",
    claim: "swapping two kept boxes with different keys always repaints in full",
    arb: fc.tuple(fc.array(footprintArb, { minLength: 2, maxLength: 8 }), fc.nat(), fc.nat()),
    pre: ([boxes, i, j]) => {
      const first = boxes[i % boxes.length];
      const second = boxes[j % boxes.length];
      return first !== undefined && second !== undefined && first.key !== second.key;
    },
    holds: ([boxes, i, j], check) => {
      const a = i % boxes.length;
      const b = j % boxes.length;
      const first = boxes[a];
      const second = boxes[b];
      if (first === undefined || second === undefined) {
        check(false, "box missing");
        return;
      }
      const swapped = boxes.with(a, second).with(b, first);
      check.equal(planRedactionRepaint({ previous: boxes, next: swapped }), { kind: "full" });
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-BG-01",
    claim:
      "blobStops fades the blob's own color from its opacity to nothing over six ordered stops",
    arb: blobArb,
    holds: (blob, check) => {
      const stops = blobStops(blob);
      check.equal(
        stops.map((s) => s.offset),
        [0, 0.2, 0.4, 0.6, 0.8, 1],
      );
      const parsed: { readonly rgb: readonly number[]; readonly alpha: number }[] = [];
      for (const s of stops) {
        const m = rgbaPattern.exec(s.color);
        if (m === null) {
          check(false, "not rgba: " + s.color);
          return;
        }
        parsed.push({ rgb: [Number(m[1]), Number(m[2]), Number(m[3])], alpha: Number(m[4]) });
      }
      for (const stop of parsed) check.equal(stop.rgb, hexToRgb(blob.color));
      const alphas = parsed.map((s) => s.alpha);
      check(Math.abs((alphas[0] ?? Number.NaN) - blob.opacity) <= 5e-4, "starts at the opacity");
      check.is(alphas.at(-1), 0);
      alphas.forEach((alpha, i) => {
        if (i > 0) check(alpha <= (alphas[i - 1] ?? Number.NaN), "alpha never rises");
      });
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-BG-02",
    claim:
      "canvasBackgroundCss stacks one radial layer per blob with the last painted on top, then the base, each at its blob's place and color",
    arb: fc.tuple(meshArb, hexArb),
    holds: ([mesh, solid], check) => {
      const background: CanvasBackground = { kind: "mesh", ...mesh };
      const css = canvasBackgroundCss(background);
      check(css.endsWith(mesh.base), "ends with the base");
      const layers = [...css.matchAll(radialLayerPattern)];
      check.is(layers.length, mesh.blobs.length);
      const topFirst = mesh.blobs.toReversed();
      layers.forEach((m, i) => {
        const blob = topFirst[i];
        if (blob === undefined) {
          check(false, "missing blob");
          return;
        }
        [blob.rx, blob.ry, blob.x, blob.y].forEach((v, k) =>
          check(Math.abs(Number(m[k + 1]) - v * 100) <= 5e-4, "layer " + String(i) + " place"),
        );
        check.equal([Number(m[5]), Number(m[6]), Number(m[7])], hexToRgb(blob.color));
      });
      check.is(canvasBackgroundCss({ kind: "solid", color: solid }), solid);
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-BG-03",
    claim:
      "gradientLine runs through the center along the angle and is just long enough that the corners get the first and last stops",
    arb: fc.tuple(fc.double({ min: -720, max: 720, noNaN: true }), boxSizeArb),
    holds: ([angle, size], check) => {
      const l = gradientLine(angle, size);
      const eps = 1e-9 * Math.max(size.width, size.height);
      check(Math.abs((l.x0 + l.x1) / 2 - size.width / 2) <= eps, "centered horizontally");
      check(Math.abs((l.y0 + l.y1) / 2 - size.height / 2) <= eps, "centered vertically");
      const length = Math.hypot(l.x1 - l.x0, l.y1 - l.y0);
      const radians = (angle * Math.PI) / 180;
      const ux = Math.sin(radians);
      const uy = -Math.cos(radians);
      check(Math.abs(l.x1 - l.x0 - ux * length) <= eps, "along the angle horizontally");
      check(Math.abs(l.y1 - l.y0 - uy * length) <= eps, "along the angle vertically");
      const corners = [
        { x: 0, y: 0 },
        { x: size.width, y: 0 },
        { x: 0, y: size.height },
        { x: size.width, y: size.height },
      ];
      const along = corners.map((c) => (c.x - l.x0) * ux + (c.y - l.y0) * uy);
      check(Math.abs(Math.min(...along)) <= eps, "a corner gets the first stop");
      check(Math.abs(Math.max(...along) - length) <= eps, "a corner gets the last stop");
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-BG-04",
    claim: "gradientLine repeats every 360 degrees and swaps its ends at 180",
    arb: fc.tuple(fc.double({ min: -360, max: 360, noNaN: true }), boxSizeArb),
    holds: ([angle, size], check) => {
      const eps = 1e-9 * Math.max(size.width, size.height);
      const same = (a: number, b: number) => Math.abs(a - b) <= eps;
      const l = gradientLine(angle, size);
      const turned = gradientLine(angle + 360, size);
      const reversed = gradientLine(angle + 180, size);
      check(same(turned.x0, l.x0) && same(turned.y0, l.y0), "360 degrees keep the start");
      check(same(turned.x1, l.x1) && same(turned.y1, l.y1), "360 degrees keep the end");
      check(same(reversed.x0, l.x1) && same(reversed.y0, l.y1), "180 degrees start at the end");
      check(same(reversed.x1, l.x0) && same(reversed.y1, l.y0), "180 degrees end at the start");
    },
    numRuns: RUNS,
  }),
  law({
    id: "INV-BG-05",
    claim:
      "a preset frame paints its preset whatever the custom fields say, and the custom one paints those fields in order",
    arb: fc.tuple(frameArb, frameArb),
    holds: ([frame, other], check) => {
      const background = frameBackground(frame);
      check.is(frameBackgroundCss(frame), canvasBackgroundCss(background));
      if (frame.preset !== "custom") {
        check.is(background, BACKGROUND_PRESETS[frame.preset].background);
        const { customMode, customColor, customColorEnd, customAngle } = other;
        const recustomized = { ...frame, customMode, customColor, customColorEnd, customAngle };
        check.is(frameBackground(recustomized), background);
        return;
      }
      if (frame.customMode === "solid") {
        check.equal(background, { kind: "solid", color: frame.customColor });
        return;
      }
      check.is(
        frameBackgroundCss(frame),
        "linear-gradient(" +
          String(frame.customAngle) +
          "deg, " +
          frame.customColor +
          " 0%, " +
          frame.customColorEnd +
          " 100%)",
      );
    },
    numRuns: RUNS,
  }),
];
