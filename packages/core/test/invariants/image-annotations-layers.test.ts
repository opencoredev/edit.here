import { isDeepStrictEqual } from "node:util";
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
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

const RUNS = { numRuns: 200 };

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
    for (const key of Object.keys(value)) {
      deepFreeze(Reflect.get(value, key));
    }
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
  before: readonly number[],
  after: readonly number[],
  shift: readonly number[],
): void {
  equal(after.length, before.length);
  after.forEach((value, index) => {
    const expected = (before[index] ?? Number.NaN) + (shift[index] ?? Number.NaN);
    ok(close(value, expected, 1e-8), "coord " + String(index));
  });
}

function expectSameAnnotation(a: ImageAnnotation, b: ImageAnnotation, eps = 1e-9): void {
  deepStrictEqual(nonGeometry(a), nonGeometry(b));
  const ca = coords(a);
  const cb = coords(b);
  equal(ca.length, cb.length);
  ca.forEach((value, index) => {
    ok(close(value, cb[index] ?? Number.NaN, eps), "coord " + String(index));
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

function expectSliderRoundTrips(kind: StrokeKind, longEdge: number, t: number): void {
  const range = annotationPixelRange({ kind, longEdge });
  ok(Number.isInteger(range.min) && Number.isInteger(range.max));
  ok(range.min >= 1);
  ok(range.max > range.min);
  const picked = Math.round(range.min + t * (range.max - range.min));
  for (const pixels of [range.min, picked, range.max]) {
    equal(sliderShows(kind, longEdge, pixels), pixels, kind + " long edge " + String(longEdge));
  }
}

// ---------------------------------------------------------------------------

describe("annotations (image/annotations.ts)", () => {
  it("INV-ANN-01: point orientation and view mapping round-trip in every orientation and crop", () => {
    expect(() =>
      fc.assert(
        fc.property(pointArb, geometryArb, (p, g) => {
          ok(closePoint(unorientPoint(orientPoint(p, g), g), p));
          ok(closePoint(orientPoint(unorientPoint(p, g), g), p));
          ok(closePoint(viewPointToSource(sourcePointToView(p, g), g), p));
          ok(closePoint(sourcePointToView(viewPointToSource(p, g), g), p));
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-ANN-02: sourceRectToView is the bounding box of its corners mapped by sourcePointToView", () => {
    const rect = fc.record({ x: near, y: near, width: extent, height: extent });
    expect(() =>
      fc.assert(
        fc.property(rect, geometryArb, (r, g) => {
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
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-ANN-03: annotationToSource undoes annotationToView for every kind and keeps every other field", () => {
    expect(() =>
      fc.assert(
        fc.property(annotationArb("v"), geometryArb, (a, g) => {
          const view = annotationToView(deepFreeze(a), g);
          equal(view.kind, a.kind);
          expectSameAnnotation(annotationToSource(view, g), a);
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-ANN-04: moveAnnotation shifts the view geometry by exactly the offset, and the opposite move undoes it", () => {
    expect(() =>
      fc.assert(
        fc.property(annotationArb("m"), geometryArb, delta, delta, (a, g, dx, dy) => {
          const moved = moveAnnotation({ annotation: deepFreeze(a), dx, dy, geometry: g });
          expectShifted(
            coords(annotationToView(a, g)),
            coords(annotationToView(moved, g)),
            shiftOf(a, dx, dy),
          );
          const back = moveAnnotation({ annotation: moved, dx: -dx, dy: -dy, geometry: g });
          expectSameAnnotation(back, a, 1e-8);
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-ANN-05: annotationSizeFromPixels is total, lands in the size range, is monotone and inverts annotationSizeToPixels", () => {
    expect(() =>
      fc.assert(
        fc.property(
          strokeKindArb,
          anyNumber,
          anyNumber,
          anyNumber,
          strokeSizeArb,
          fc.double({ min: 1, max: 1e5, noNaN: true }),
          (kind, pixels, more, longEdge, size, edge) => {
            const s = annotationSizeFromPixels({ pixels, kind, longEdge });
            ok(s >= ANNOTATION_SIZE_MIN && s <= ANNOTATION_SIZE_MAX);
            if (!Number.isNaN(pixels) && !Number.isNaN(more)) {
              const lo = Math.min(pixels, more);
              const hi = Math.max(pixels, more);
              ok(
                annotationSizeFromPixels({ pixels: lo, kind, longEdge }) <=
                  annotationSizeFromPixels({ pixels: hi, kind, longEdge }),
              );
            }
            const shown = annotationSizeToPixels({ size, kind, longEdge: edge });
            const back = annotationSizeFromPixels({ pixels: shown, kind, longEdge: edge });
            ok(close(back, size, 1e-12));
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-ANN-06: on images with a long edge of at least 50 px, every pixel value the size slider offers round-trips through the stored size", () => {
    expect(() =>
      fc.assert(
        fc.property(strokeKindArb, fc.integer({ min: 50, max: 20000 }), unit, (kind, longEdge, t) =>
          expectSliderRoundTrips(kind, longEdge, t),
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it.fails("CEX-ANN-01: every pixel value the size slider offers is one a size can draw", () => {
    expect(() =>
      fc.assert(
        fc.property(strokeKindArb, fc.integer({ min: 1, max: 20000 }), unit, (kind, longEdge, t) =>
          expectSliderRoundTrips(kind, longEdge, t),
        ),
        { ...RUNS, examples: [["pen", 1, 0]] },
      ),
    ).not.toThrow();
  });

  it("INV-ANN-07: textAnnotationBox and textAnchorFromTopLeft are inverses in every orientation", () => {
    const layout = fc.record({
      text: fc.string({ maxLength: 20 }),
      fontSize: fc.double({ min: 1, max: 200, noNaN: true }),
      view: viewSizeArb,
      orientation: orientationArb,
    });
    expect(() =>
      fc.assert(
        fc.property(layout, pointArb, (l, p) => {
          const args = { ...l, measure: estimateTextWidth };
          const anchor = textAnchorFromTopLeft({ ...args, topLeft: p });
          const box = textAnnotationBox({ ...args, anchor });
          ok(closePoint({ x: box.x, y: box.y }, p));
          const fromAnchor = textAnnotationBox({ ...args, anchor: p });
          const again = textAnchorFromTopLeft({
            ...args,
            topLeft: { x: fromAnchor.x, y: fromAnchor.y },
          });
          ok(closePoint(again, p));
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-ANN-08: a label anchored at the source's top-left corner sits in that view corner and stays inside the image when it fits", () => {
    const layout = fc.record({
      text: fc.string({ minLength: 1, maxLength: 12 }),
      fontSize: fc.double({ min: 1, max: 60, noNaN: true }),
      view: viewSizeArb,
      orientation: orientationArb,
    });
    expect(() =>
      fc.assert(
        fc.property(layout, (l) => {
          const geometry: ImageGeometry = { ...l.orientation, crop: FULL_RECT };
          const anchor = sourcePointToView({ x: 0, y: 0 }, geometry);
          const corner = textAnchorCorner(l.orientation);
          deepStrictEqual(anchor, { x: corner.right ? 1 : 0, y: corner.bottom ? 1 : 0 });
          const box = textAnnotationBox({ ...l, anchor, measure: estimateTextWidth });
          if (box.width > 1 || box.height > 1) return;
          const slack = 1e-12;
          ok(box.x >= -slack && box.y >= -slack);
          ok(box.x + box.width <= 1 + slack && box.y + box.height <= 1 + slack);
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-ANN-09: every annotation is hit on its own geometry with no tolerance, and is the topmost hit when drawn last", () => {
    expect(() =>
      fc.assert(
        fc.property(annotationListArb, annotationArb("top"), contextArb, (others, a, context) => {
          const annotations = [...others, a];
          for (const point of ownPoints(a, context)) {
            ok(hitsAnnotation({ annotation: a, point, context, tolerance: 0 }));
            equal(annotationAt({ annotations, point, context, tolerance: 0 }), a);
          }
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-ANN-10: with a tolerance up to 6 px, a hit is never farther than the tolerance outside annotationBounds", () => {
    const spot = fc.record({
      u: fc.double({ min: -0.3, max: 1.3, noNaN: true }),
      v: fc.double({ min: -0.3, max: 1.3, noNaN: true }),
    });
    expect(() =>
      fc.assert(
        fc.property(
          annotationArb("h"),
          contextArb,
          fc.double({ min: 0, max: 6, noNaN: true }),
          spot,
          (a, context, tolerance, { u, v }) => {
            const b = annotationBounds(a, context);
            const point = { x: b.x + u * b.width, y: b.y + v * b.height };
            if (!hitsAnnotation({ annotation: a, point, context, tolerance })) return;
            const outX = Math.max(b.x - point.x, point.x - (b.x + b.width), 0) * context.view.width;
            const outY =
              Math.max(b.y - point.y, point.y - (b.y + b.height), 0) * context.view.height;
            ok(outX <= tolerance + 1e-6);
            ok(outY <= tolerance + 1e-6);
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-ANN-11: hit testing grows with the tolerance, and annotationAt returns the last annotation that hits", () => {
    const tolerance = fc.double({ min: 0, max: 20, noNaN: true });
    const jitter = fc.double({ min: -0.05, max: 0.05, noNaN: true });
    expect(() =>
      fc.assert(
        fc.property(
          annotationListArb,
          contextArb,
          fc.nat(),
          jitter,
          jitter,
          tolerance,
          tolerance,
          (annotations, context, pick, jx, jy, t1, t2) => {
            const lo = Math.min(t1, t2);
            const hi = Math.max(t1, t2);
            const target = annotations[pick % Math.max(1, annotations.length)];
            const own = target === undefined ? undefined : ownPoints(target, context)[0];
            const point =
              own === undefined ? { x: 0.5 + jx, y: 0.5 + jy } : { x: own.x + jx, y: own.y + jy };
            const hitting = annotations.filter((annotation) => {
              const hitLo = hitsAnnotation({ annotation, point, context, tolerance: lo });
              if (hitLo) {
                ok(hitsAnnotation({ annotation, point, context, tolerance: hi }));
              }
              return hitLo;
            });
            equal(
              annotationAt({ annotations, point, context, tolerance: lo }),
              hitting.at(-1) ?? null,
            );
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-ANN-12: a usable drawing stays usable on a larger view, and text is usable exactly when it has non-space text", () => {
    const growth = fc.record({
      width: fc.integer({ min: 0, max: 2000 }),
      height: fc.integer({ min: 0, max: 2000 }),
    });
    expect(() =>
      fc.assert(
        fc.property(annotationArb("u"), viewSizeArb, growth, (a, view, grow) => {
          const larger = { width: view.width + grow.width, height: view.height + grow.height };
          if (isUsableAnnotation(a, view)) ok(isUsableAnnotation(a, larger));
          if (a.kind === "text") equal(isUsableAnnotation(a, view), a.text.trim() !== "");
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-ANN-13: removeImageAnnotation undoes addImageAnnotation of a new id, and a removal clears only its own selection", () => {
    expect(() =>
      fc.assert(
        fc.property(stateArb, annotationArb("new"), (s, a) => {
          deepFreeze(s);
          deepFreeze(a);
          const added = addImageAnnotation(s, a);
          equal(added.selectedAnnotationId, "new");
          ok(sameItems(added.annotations, [...s.annotations, a]));
          const ids = added.annotations.map((x) => x.id);
          equal(new Set(ids).size, ids.length);
          const removed = removeImageAnnotation(added, "new");
          ok(sameItems(removed.annotations, s.annotations));
          equal(removed.selectedAnnotationId, null);
          for (const id of [...s.annotations.map((x) => x.id), "zz"]) {
            const out = removeImageAnnotation(s, id);
            ok(
              sameItems(
                out.annotations,
                s.annotations.filter((x) => x.id !== id),
              ),
            );
            equal(
              out.selectedAnnotationId,
              s.selectedAnnotationId === id ? null : s.selectedAnnotationId,
            );
          }
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-ANN-14: replaceImageAnnotation swaps only the entry with that id, in place, and is idempotent", () => {
    expect(() =>
      fc.assert(
        fc.property(stateArb, fc.nat(), annotationArb("x"), (s, pick, body) => {
          deepFreeze(s);
          const missing = replaceImageAnnotation(s, withId(body, "zz"));
          ok(sameItems(missing.annotations, s.annotations));
          const index = pick % Math.max(1, s.annotations.length);
          const target = s.annotations[index];
          if (target === undefined) return;
          const replacement = withId(body, target.id);
          const out = replaceImageAnnotation(s, replacement);
          deepStrictEqual(
            out.annotations.map((x) => x.id),
            s.annotations.map((x) => x.id),
          );
          out.annotations.forEach((x, i) => equal(x, i === index ? replacement : s.annotations[i]));
          const again = replaceImageAnnotation(out, replacement);
          ok(sameItems(again.annotations, out.annotations));
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-ANN-15: applyAnnotationStyle sets the style, restyles only a selected drawing in select mode, and two patches equal their merge", () => {
    expect(() =>
      fc.assert(
        fc.property(stateArb, stylePatchArb, stylePatchArb, (s, p1, p2) => {
          deepFreeze(s);
          const out = applyAnnotationStyle(s, p1);
          deepStrictEqual(out.annotationStyle, { ...s.annotationStyle, ...p1 });
          s.annotations.forEach((a, i) => {
            const b = out.annotations[i];
            const restyled =
              s.tool === "select" && a.id === s.selectedAnnotationId && isStrokeAnnotation(a);
            if (restyled) deepStrictEqual(b, { ...a, ...p1 });
            else equal(b, a);
          });
          deepStrictEqual(applyAnnotationStyle(out, p2), applyAnnotationStyle(s, { ...p1, ...p2 }));
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-ANN-16: only select mode keeps and shows the selection, so a drawing tool's style never restyles an existing drawing", () => {
    expect(() =>
      fc.assert(
        fc.property(stateArb, toolArb, stylePatchArb, (s, tool, patch) => {
          deepFreeze(s);
          const t = selectImageTool(s, tool);
          equal(t.tool, tool);
          equal(t.selectedAnnotationId, tool === "select" ? s.selectedAnnotationId : null);
          const shown = selectedAnnotation(t);
          if (tool !== "select") {
            equal(shown, null);
            equal(applyAnnotationStyle(t, patch).annotations, t.annotations);
            return;
          }
          equal(shown, s.annotations.find((a) => a.id === s.selectedAnnotationId) ?? null);
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-ANN-17: bring forward and send backward permute the list, undo each other, and annotationOrder says when they move", () => {
    expect(() =>
      fc.assert(
        fc.property(stateArb, fc.nat(), (s, pick) => {
          deepFreeze(s);
          equal(bringAnnotationForward(s, "zz"), s);
          equal(sendAnnotationBackward(s, "zz"), s);
          const target = s.annotations[pick % Math.max(1, s.annotations.length)];
          if (target === undefined) return;
          const order = annotationOrder(s, target.id);
          const up = bringAnnotationForward(s, target.id);
          const down = sendAnnotationBackward(s, target.id);
          equal(up === s, order.atFront);
          equal(down === s, order.atBack);
          for (const moved of [up, down]) {
            equal(moved.annotations.length, s.annotations.length);
            deepStrictEqual(new Set(moved.annotations), new Set(s.annotations));
          }
          if (!order.atFront) {
            equal(up.annotations.indexOf(target), s.annotations.indexOf(target) + 1);
            const back = sendAnnotationBackward(up, target.id);
            ok(sameItems(back.annotations, s.annotations));
          }
          if (!order.atBack) {
            const back = bringAnnotationForward(down, target.id);
            ok(sameItems(back.annotations, s.annotations));
          }
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-ANN-18: duplicateImageAnnotation puts a shifted copy with the new id right above the original and selects it", () => {
    expect(() =>
      fc.assert(
        fc.property(stateArb, fc.nat(), pointArb, (s, pick, offset) => {
          deepFreeze(s);
          equal(duplicateImageAnnotation({ state: s, id: "zz", newId: "copy", offset }), s);
          const index = pick % Math.max(1, s.annotations.length);
          const original = s.annotations[index];
          if (original === undefined) return;
          const out = duplicateImageAnnotation({
            state: s,
            id: original.id,
            newId: "copy",
            offset,
          });
          equal(out.annotations.length, s.annotations.length + 1);
          const copy = out.annotations[index + 1];
          if (copy === undefined) throw new Error("copy missing");
          equal(copy.id, "copy");
          equal(out.selectedAnnotationId, "copy");
          ok(sameItems(out.annotations.toSpliced(index + 1, 1), s.annotations));
          expectShifted(
            coords(annotationToView(original, s)),
            coords(annotationToView(copy, s)),
            shiftOf(original, offset.x, offset.y),
          );
          deepStrictEqual(nonGeometry(copy), nonGeometry(withId(original, "copy")));
          ok(sameItems(removeImageAnnotation(out, "copy").annotations, s.annotations));
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it.fails("CEX-ANN-02: restyling that changes no drawing makes no undo step", () => {
    const pen: StrokeAnnotation = {
      id: "a0",
      kind: "pen",
      color: "#ff3b30",
      size: 0.005,
      points: [{ x: 0, y: 0 }],
    };
    const pinned: ImageDocumentState = {
      ...createInitialImageState(),
      annotations: [pen],
      selectedAnnotationId: "a0",
    };
    expect(() =>
      fc.assert(
        fc.property(stateArb, stylePatchArb, (s, patch) => {
          const next = commitImageState(createHistory(s), applyAnnotationStyle(s, patch));
          const drawingsChanged = !isDeepStrictEqual(next.present.annotations, s.annotations);
          equal(next.past.length, drawingsChanged ? 1 : 0);
        }),
        { ...RUNS, examples: [[pinned, {}]] },
      ),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------

describe("image layers (image/layers.ts)", () => {
  const looseRect = fc.record({
    x: fc.double({ min: -10, max: 10, noNaN: true }),
    y: fc.double({ min: -10, max: 10, noNaN: true }),
    width: fc.double({ min: 0, max: 10, noNaN: true }),
    height: fc.double({ min: 0, max: 10, noNaN: true }),
  });

  it("INV-LAYER-01: unionRects holds every rect, touches the extreme edges and ignores order and repeats", () => {
    expect(() =>
      fc.assert(
        fc.property(
          looseRect,
          fc.array(looseRect, { maxLength: 6 }),
          fc.nat(),
          (first, rest, k) => {
            const all = [first, ...rest];
            const u = unionRects(first, ...rest);
            const slack = 1e-9;
            for (const r of all) {
              ok(r.x >= u.x - slack && r.y >= u.y - slack);
              ok(r.x + r.width <= u.x + u.width + slack);
              ok(r.y + r.height <= u.y + u.height + slack);
            }
            ok(all.some((r) => r.x === u.x) && all.some((r) => r.y === u.y));
            ok(all.some((r) => close(r.x + r.width, u.x + u.width)));
            ok(all.some((r) => close(r.y + r.height, u.y + u.height)));
            const shift = k % all.length;
            const [head, ...tail] = [...all.slice(shift), ...all.slice(0, shift)];
            if (head === undefined) throw new Error("empty");
            ok(closeRect(unionRects(head, ...tail), u));
            ok(closeRect(unionRects(u, ...all), u));
            ok(closeRect(unionRects(first), first));
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYER-02: imageCompositionBounds holds the base within the reach, ignores drawings, and is the base exactly when no layer sticks out", () => {
    expect(() =>
      fc.assert(
        fc.property(annotationListArb, geometryArb, (annotations, g) => {
          deepFreeze(annotations);
          const b = imageCompositionBounds(annotations, g);
          const slack = 1e-12;
          ok(b.x <= 0 && b.y <= 0);
          ok(b.x + b.width >= 1 - slack && b.y + b.height >= 1 - slack);
          ok(b.x >= -COMPOSITION_REACH && b.y >= -COMPOSITION_REACH);
          ok(b.x + b.width <= 1 + COMPOSITION_REACH);
          ok(b.y + b.height <= 1 + COMPOSITION_REACH);
          deepStrictEqual(imageCompositionBounds(imageLayers(annotations), g), b);
          const onBase = imageLayers(annotations).every((layer) => {
            const r = sourceRectToView(layer.rect, g);
            return r.x >= 0 && r.y >= 0 && r.x + r.width <= 1 && r.y + r.height <= 1;
          });
          equal(isExpandedComposition(b), !onBase);
          if (onBase) ok(closeRect(b, BASE_VIEW_RECT, 0));
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYER-03: compositionPieces are the base then each image layer in paint order, and the bounds are the tightest box holding them within the reach", () => {
    expect(() =>
      fc.assert(
        fc.property(annotationListArb, geometryArb, (annotations, g) => {
          const pieces = compositionPieces(annotations, g);
          const layers = annotations.filter(isImageLayer);
          deepStrictEqual(pieces[0], { rect: BASE_VIEW_RECT, radius: null });
          deepStrictEqual(
            pieces.slice(1).map((p) => p.radius),
            layers.map((l) => l.radius),
          );
          const b = imageCompositionBounds(annotations, g);
          const lo = -COMPOSITION_REACH;
          const hi = 1 + COMPOSITION_REACH;
          const slack = 1e-9;
          for (const { rect: r } of pieces) {
            ok(Math.max(r.x, lo) >= b.x - slack && Math.max(r.y, lo) >= b.y - slack);
            ok(Math.min(r.x + r.width, hi) <= b.x + b.width + slack);
            ok(Math.min(r.y + r.height, hi) <= b.y + b.height + slack);
          }
          const rects = pieces.map((p) => p.rect);
          const right = b.x + b.width;
          const bottom = b.y + b.height;
          ok([lo, ...rects.map((r) => r.x)].some((x) => close(x, b.x)));
          ok([lo, ...rects.map((r) => r.y)].some((y) => close(y, b.y)));
          ok([hi, ...rects.map((r) => r.x + r.width)].some((x) => close(x, right)));
          ok([hi, ...rects.map((r) => r.y + r.height)].some((y) => close(y, bottom)));
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYER-04: imageLayerPlacement keeps a layer no bigger than the reach wholly inside it, and right of everything when that fits", () => {
    const lo = -COMPOSITION_REACH;
    const hi = 1 + COMPOSITION_REACH;
    const boundsArb = fc
      .record({
        x0: fc.double({ min: lo, max: 0, noNaN: true }),
        y0: fc.double({ min: lo, max: 0, noNaN: true }),
        x1: fc.double({ min: 1, max: hi, noNaN: true }),
        y1: fc.double({ min: 1, max: hi, noNaN: true }),
      })
      .map(({ x0, y0, x1, y1 }) => ({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 }));
    const fraction = fc.record({ u: unit, v: unit, w: unit, h: unit });
    const side = fc.double({ min: 0.001, max: hi, noNaN: true });
    expect(() =>
      fc.assert(
        fc.property(
          boundsArb,
          fc.array(fraction, { maxLength: 6 }),
          fc.option(fc.nat(), { nil: null }),
          fc.record({ width: side, height: side }),
          (bounds, fractions, lastIndex, size) => {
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
            equal(r.width, size.width);
            equal(r.height, size.height);
            const eps = 1e-9;
            ok(r.x >= lo - eps && r.y >= lo - eps);
            ok(r.x + r.width <= hi + eps && r.y + r.height <= hi + eps);
            const rightX = bounds.x + bounds.width + 0.04;
            if (rightX + size.width <= hi && bounds.y + size.height <= hi) {
              equal(r.x, rightX);
              equal(r.y, bounds.y);
            }
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYER-05: placed pictures are appended and selected, never clipped, never bigger than the base, and keep their shape on screen", () => {
    const natural = fc.record({
      width: fc.integer({ min: 1, max: 6000 }),
      height: fc.integer({ min: 1, max: 6000 }),
    });
    const anySource = fc.record({
      width: fc.integer({ min: 1, max: 4000 }),
      height: fc.integer({ min: 1, max: 4000 }),
    });
    expect(() =>
      fc.assert(
        fc.property(
          stateArb,
          anySource,
          fc.array(natural, { minLength: 1, maxLength: 5 }),
          (s, source, naturals) => {
            let state = deepFreeze(s);
            naturals.forEach((size, i) => {
              const id = "p" + String(i);
              const assetId = "asset" + String(i);
              const next = placeImageLayer({ state, source, natural: size, id, assetId });
              equal(next.tool, "select");
              equal(next.selectedAnnotationId, id);
              ok(sameItems(next.annotations.slice(0, -1), state.annotations));
              const layer = next.annotations.at(-1);
              if (layer === undefined || layer.kind !== "image") throw new Error("no layer placed");
              deepStrictEqual(
                [layer.id, layer.assetId, layer.naturalWidth, layer.naturalHeight, layer.radius],
                [id, assetId, size.width, size.height, 0],
              );
              const view = sourceRectToView(layer.rect, next);
              const b = imageCompositionBounds(next.annotations, next);
              const eps = 1e-7;
              ok(view.x >= b.x - eps && view.y >= b.y - eps);
              ok(view.x + view.width <= b.x + b.width + eps);
              ok(view.y + view.height <= b.y + b.height + eps);
              const crop = croppedPixelSize(source, next);
              const shownWidth = view.width * crop.width;
              const shownHeight = view.height * crop.height;
              const quarter = next.rotation === 90 || next.rotation === 270;
              const aspect = quarter ? size.height / size.width : size.width / size.height;
              ok(close(shownWidth / shownHeight, aspect, 1e-7));
              ok(
                Math.max(shownWidth, shownHeight) <= Math.max(crop.width, crop.height) * (1 + 1e-9),
              );
              state = deepFreeze(next);
            });
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  const layerWithCrop = layerArb("l");

  it("INV-LAYER-06: cropImageLayer keeps the kept pixels where they were on the canvas, at the same scale", () => {
    expect(() =>
      fc.assert(
        fc.property(layerWithCrop, cropArb, (layer, crop) => {
          deepFreeze(layer);
          const out = cropImageLayer(layer, crop);
          const before = imageLayerCrop(layer);
          const after = imageLayerCrop(out);
          const kx = layer.rect.width / before.width;
          const ky = layer.rect.height / before.height;
          ok(close(out.rect.width / after.width, kx));
          ok(close(out.rect.height / after.height, ky));
          for (const u of [after.x, after.x + after.width]) {
            const was = layer.rect.x + (u - before.x) * kx;
            const now = out.rect.x + (u - after.x) * (out.rect.width / after.width);
            ok(close(was, now));
          }
          for (const v of [after.y, after.y + after.height]) {
            const was = layer.rect.y + (v - before.y) * ky;
            const now = out.rect.y + (v - after.y) * (out.rect.height / after.height);
            ok(close(was, now));
          }
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYER-07: layer crops don't depend on the path: cropping twice equals cropping once, and the whole picture restores the rect", () => {
    expect(() =>
      fc.assert(
        fc.property(layerWithCrop, cropArb, cropArb, (layer, c, d) => {
          const twice = cropImageLayer(cropImageLayer(layer, c), d);
          const once = cropImageLayer(layer, d);
          deepStrictEqual(twice.crop, once.crop);
          ok(closeRect(twice.rect, once.rect));
          const restored = cropImageLayer(cropImageLayer(layer, c), imageLayerCrop(layer));
          ok(closeRect(restored.rect, layer.rect));
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYER-08: cropImageLayer is total: any crop, NaN and infinities included, is stored clamped with a finite rect, and reapplying it changes nothing", () => {
    const rawCrop = fc.record({ x: edgy, y: edgy, width: edgy, height: edgy });
    expect(() =>
      fc.assert(
        fc.property(layerWithCrop, rawCrop, (layer, raw) => {
          const out = cropImageLayer(layer, raw);
          deepStrictEqual(out.crop, clampNormalizedRect(raw));
          ok(Object.values(out.rect).every(Number.isFinite));
          const again = cropImageLayer(out, raw);
          deepStrictEqual(again.crop, out.crop);
          ok(closeRect(again.rect, out.rect));
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYER-09: setImageLayerCrop crops only the named image layer and returns the very same state otherwise", () => {
    expect(() =>
      fc.assert(
        fc.property(
          stateArb,
          fc.constantFrom("a0", "a1", "a2", "a3", "zz"),
          cropArb,
          (s, id, crop) => {
            deepFreeze(s);
            const out = setImageLayerCrop({ state: s, id, crop });
            const target = s.annotations.find((a) => a.id === id);
            if (target === undefined || target.kind !== "image") {
              equal(out, s);
              return;
            }
            s.annotations.forEach((a, i) => {
              if (a === target) deepStrictEqual(out.annotations[i], cropImageLayer(target, crop));
              else equal(out.annotations[i], a);
            });
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYER-10: imageLayerCropPixels gives whole pixels within the picture, the picture's size uncropped, and never more for a smaller crop", () => {
    expect(() =>
      fc.assert(
        fc.property(layerWithCrop, cropArb, unit, unit, (layer, crop, tw, th) => {
          deepStrictEqual(imageLayerCropPixels(layer, FULL_RECT), {
            width: layer.naturalWidth,
            height: layer.naturalHeight,
          });
          const px = imageLayerCropPixels(layer, crop);
          ok(Number.isInteger(px.width) && Number.isInteger(px.height));
          ok(px.width >= 1 && px.width <= layer.naturalWidth);
          ok(px.height >= 1 && px.height <= layer.naturalHeight);
          const inner = { ...crop, width: crop.width * tw, height: crop.height * th };
          const smaller = imageLayerCropPixels(layer, inner);
          ok(smaller.width <= px.width && smaller.height <= px.height);
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  const boxArb = fc.record({
    x: fc.double({ min: -1, max: 2, noNaN: true }),
    y: fc.double({ min: -1, max: 2, noNaN: true }),
    width: fc.double({ min: 0.01, max: 2, noNaN: true }),
    height: fc.double({ min: 0.01, max: 2, noNaN: true }),
  });
  const cornerArb = fc.constantFrom(...CORNERS);

  it("INV-LAYER-11: resizeBox keeps the opposite corner fixed and the sides at least the minimum, keeps the shape when asked, and a free drag moves the corner by the drag", () => {
    expect(() =>
      fc.assert(
        fc.property(
          boxArb,
          cornerArb,
          delta,
          delta,
          viewSizeArb,
          fc.boolean(),
          fc.integer({ min: 1, max: 40 }),
          (box, corner, dx, dy, view, keepAspect, minPixels) => {
            const r = resizeBox({ box, corner, dx, dy, view, keepAspect, minPixels });
            ok(closePoint(oppositeCorner(r, corner), oppositeCorner(box, corner)));
            ok(r.width * view.width >= minPixels - 1e-6);
            ok(r.height * view.height >= minPixels - 1e-6);
            if (keepAspect) ok(close(r.width / r.height, box.width / box.height));
            if (box.width * view.width >= minPixels && box.height * view.height >= minPixels) {
              const still = resizeBox({ box, corner, dx: 0, dy: 0, view, keepAspect, minPixels });
              ok(closeRect(still, box));
            }
            if (keepAspect) return;
            const { east, south } = cornerSides(corner);
            const was = draggedCorner(box, corner);
            const now = draggedCorner(r, corner);
            if ((box.width + (east ? dx : -dx)) * view.width >= minPixels) {
              ok(close(now.x, was.x + dx));
            }
            if ((box.height + (south ? dy : -dy)) * view.height >= minPixels) {
              ok(close(now.y, was.y + dy));
            }
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYER-12: resizeAnnotation keeps the corner opposite the handle fixed for boxes, strokes, pictures and text, and text keeps its shape and size range", () => {
    const resizable = annotationArb("r").filter((a) => a.kind !== "arrow");
    expect(() =>
      fc.assert(
        fc.property(
          resizable,
          contextArb,
          cornerArb,
          delta,
          delta,
          fc.boolean(),
          (a, context, corner, dx, dy, keepAspect) => {
            const before = annotationShapeBounds(a, context);
            fc.pre(before.width > 1e-6 && before.height > 1e-6);
            const out = resizeAnnotation({
              annotation: deepFreeze(a),
              handle: corner,
              dx,
              dy,
              context,
              keepAspect,
            });
            equal(out.kind, a.kind);
            equal(out.id, a.id);
            const after = annotationShapeBounds(out, context);
            const fixed = oppositeCorner(after, corner);
            ok(closePoint(fixed, oppositeCorner(before, corner), 1e-7));
            if (out.kind !== "text") return;
            ok(out.size >= ANNOTATION_SIZE_MIN && out.size <= ANNOTATION_SIZE_MAX);
            ok(close(after.width / after.height, before.width / before.height, 1e-7));
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYER-13: dragging an arrow end moves only that end by the drag, and a handle the annotation lacks changes nothing", () => {
    const arrowArb = fc.record({
      id: fc.constant("arrow"),
      kind: fc.constant("arrow" as const),
      color: colorArb,
      size: strokeSizeArb,
      from: pointArb,
      to: pointArb,
    });
    expect(() =>
      fc.assert(
        fc.property(
          arrowArb,
          annotationArb("other").filter((a) => a.kind !== "arrow"),
          contextArb,
          fc.constantFrom("from" as const, "to" as const),
          cornerArb,
          delta,
          delta,
          (arrow, other, context, end, corner, dx, dy) => {
            const args = { dx, dy, context, keepAspect: false };
            const out = resizeAnnotation({ ...args, annotation: arrow, handle: end });
            if (out.kind !== "arrow") throw new Error("kind changed");
            const v0 = annotationToView(arrow, context.geometry);
            const v1 = annotationToView(out, context.geometry);
            const moved = end === "from" ? v1.from : v1.to;
            const kept = end === "from" ? v1.to : v1.from;
            const was = end === "from" ? v0.from : v0.to;
            const still = end === "from" ? v0.to : v0.from;
            ok(closePoint(moved, { x: was.x + dx, y: was.y + dy }, 1e-8));
            ok(closePoint(kept, still, 1e-8));
            equal(resizeAnnotation({ ...args, annotation: arrow, handle: corner }), arrow);
            equal(resizeAnnotation({ ...args, annotation: other, handle: end }), other);
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------

describe("image document and undo (image/document.ts)", () => {
  it("INV-DOC-01: imageDocumentChanged ignores view fields and copied values, sees every document edit, and is symmetric", () => {
    expect(() =>
      fc.assert(
        fc.property(docArb, viewPatchArb, docEditArb, (s, patch, edit) => {
          ok(!imageDocumentChanged(s, s));
          ok(!imageDocumentChanged(s, { ...s, ...patch }));
          const copied = { ...s, frame: { ...s.frame }, crop: { ...s.crop } };
          ok(!imageDocumentChanged(s, copied));
          const next = applyDocEdit(s, edit);
          if (next === null) return;
          ok(imageDocumentChanged(s, next));
          ok(imageDocumentChanged(next, s));
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-DOC-02: commitImageState changes the present in place for view edits and pushes exactly one undo step for document edits", () => {
    expect(() =>
      fc.assert(
        fc.property(docArb, viewPatchArb, docEditArb, (s, patch, edit) => {
          const history: ImageHistory = deepFreeze({
            past: [],
            present: s,
            future: [createInitialImageState()],
          });
          equal(commitImageState(history, s), history);
          const viewed = { ...s, ...patch };
          const v = commitImageState(history, viewed);
          equal(v.present, viewed);
          equal(v.past, history.past);
          equal(v.future, history.future);
          const next = applyDocEdit(s, edit);
          if (next === null) return;
          const d = commitImageState(history, next);
          equal(d.present, next);
          equal(d.past.length, 1);
          equal(d.past[0], s);
          deepStrictEqual(d.future, []);
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-DOC-03: undo and redo restore the document fields, carry the tool and styles over, and never leave a dangling selection", () => {
    expect(() =>
      fc.assert(
        fc.property(docArb, sessionArb, (start, ops) => {
          let history: ImageHistory = createHistory(deepFreeze(start));
          ops.forEach((op, index) => {
            const next = stepSession(history, op, index);
            if (op.kind === "undo" || op.kind === "redo") {
              const target = op.kind === "undo" ? history.past.at(-1) : history.future[0];
              if (target !== undefined) {
                deepStrictEqual(docFields(next.present), docFields(target));
                deepStrictEqual(carriedView(next.present), carriedView(history.present));
                const { selectedAnnotationId: a, selectedRedactionId: r } = history.present;
                const keepA = a !== null && next.present.annotations.some((x) => x.id === a);
                const keepR = r !== null && next.present.redactions.some((x) => x.id === r);
                equal(next.present.selectedAnnotationId, keepA ? a : null);
                equal(next.present.selectedRedactionId, keepR ? r : null);
              }
            }
            history = next;
          });
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-DOC-04: after any session, redo undoes undo, and undoing everything then redoing everything returns to the first and the newest document", () => {
    expect(() =>
      fc.assert(
        fc.property(docArb, sessionArb, (start, ops) => {
          let history: ImageHistory = createHistory(start);
          ops.forEach((op, index) => {
            history = stepSession(history, op, index);
            if (canUndo(history)) {
              deepStrictEqual(
                docFields(redoImageState(undoImageState(history)).present),
                docFields(history.present),
              );
            }
          });
          let walked = history;
          while (canRedo(walked)) walked = redoImageState(walked);
          const tip = docFields(walked.present);
          while (canUndo(walked)) walked = undoImageState(walked);
          deepStrictEqual(docFields(walked.present), docFields(start));
          while (canRedo(walked)) walked = redoImageState(walked);
          deepStrictEqual(docFields(walked.present), tip);
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-DOC-05: undo and redo return the same history exactly when there is nothing to undo or redo", () => {
    expect(() =>
      fc.assert(
        fc.property(docArb, sessionArb, (start, ops) => {
          let history: ImageHistory = createHistory(start);
          ops.forEach((op, index) => {
            equal(undoImageState(history) === history, !canUndo(history));
            equal(redoImageState(history) === history, !canRedo(history));
            history = stepSession(history, op, index);
          });
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-DOC-06: createImageDocument is total and differs from the initial state only in a frame sized into range", () => {
    expect(() =>
      fc.assert(
        fc.property(fc.record({ width: anyNumber, height: anyNumber }), (size) => {
          const doc = createImageDocument(size);
          const { padding, radius } = doc.frame;
          ok(Number.isInteger(padding) && padding >= 24 && padding <= 400);
          ok(Number.isInteger(radius) && radius >= 8 && radius <= 120);
          const initial = createInitialImageState();
          deepStrictEqual(
            { ...doc, frame: { ...doc.frame, padding: 0, radius: 0 } },
            {
              ...initial,
              frame: { ...initial.frame, padding: 0, radius: 0 },
            },
          );
          const history = createImageHistory(size);
          ok(!(canUndo(history) || canRedo(history)));
          deepStrictEqual(history.present, doc);
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-DOC-07: applyRedactionStyle sets the style, restyles only the selected box, and leaves the boxes alone with nothing selected", () => {
    expect(() =>
      fc.assert(
        fc.property(docArb, redactionStyleArb, (s, style) => {
          deepFreeze(s);
          const out = applyRedactionStyle(s, style);
          equal(out.redactionStyle, style);
          if (s.selectedRedactionId === null) {
            equal(out.redactions, s.redactions);
            equal(commitImageState(createHistory(s), out).past.length, 0);
          }
          s.redactions.forEach((box, i) => {
            if (box.id === s.selectedRedactionId) {
              deepStrictEqual(out.redactions[i], { ...box, style });
            } else {
              equal(out.redactions[i], box);
            }
          });
          deepStrictEqual(applyRedactionStyle(out, style), out);
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it.fails("CEX-DOC-01: applying the selected box's own redaction style makes no undo step", () => {
    const box = createRedaction({ id: "r0", rect: FULL_RECT, style: "blackout" });
    const pinned: ImageDocumentState = {
      ...createInitialImageState(),
      redactions: [box],
      selectedRedactionId: "r0",
    };
    expect(() =>
      fc.assert(
        fc.property(docArb, redactionStyleArb, (s, style) => {
          const next = commitImageState(createHistory(s), applyRedactionStyle(s, style));
          const boxesChanged = !isDeepStrictEqual(next.present.redactions, s.redactions);
          equal(next.past.length, boxesChanged ? 1 : 0);
        }),
        { ...RUNS, examples: [[pinned, "blackout"]] },
      ),
    ).not.toThrow();
  });

  it("INV-DOC-08: enterFrameTool turns the frame on only on the first visit, is idempotent, and later visits make no undo step", () => {
    expect(() =>
      fc.assert(
        fc.property(docArb, fc.boolean(), (s, first) => {
          deepFreeze(s);
          const out = enterFrameTool(s, first);
          equal(out.tool, "frame");
          equal(out.frame.enabled, s.frame.enabled || first);
          if (!first || s.frame.enabled) equal(out.frame, s.frame);
          deepStrictEqual(enterFrameTool(out, first), out);
          const steps = commitImageState(createHistory(s), out).past.length;
          equal(steps, first && !s.frame.enabled ? 1 : 0);
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-DOC-09: quarter turns and rotations convert both ways, add like angles, repeat every four turns, and any number maps to a rotation", () => {
    expect(() =>
      fc.assert(
        fc.property(
          rotationArb,
          rotationArb,
          fc.integer({ min: -1000, max: 1000 }),
          anyNumber,
          (a, b, k, x) => {
            equal(rotationFromQuarterTurns(quarterTurns(a)), a);
            equal(rotationFromQuarterTurns(quarterTurns(a) + quarterTurns(b)), (a + b) % 360);
            equal(rotationFromQuarterTurns(k + 4), rotationFromQuarterTurns(k));
            equal(rotationFromQuarterTurns(-k), (360 - rotationFromQuarterTurns(k)) % 360);
            const any = rotationFromQuarterTurns(x);
            ok(ROTATIONS.includes(any));
            if (!Number.isFinite(x)) equal(any, 0);
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });
});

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

describe("repaint planning (annotations.ts repaint, redaction-repaint.ts)", () => {
  it("INV-REPAINT-01: annotationListChange only claims what is true, and finds a single append or replacement", () => {
    expect(() =>
      fc.assert(
        fc.property(
          annotationListArb,
          annotationArb("fresh"),
          fc.array(fc.nat({ max: 8 }), { maxLength: 7 }),
          fc.constantFrom("copy" as const, "append" as const, "replace" as const, "any" as const),
          fc.nat(),
          (base, fresh, picks, mode, at) => {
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
            const isAppend =
              after.length === base.length + 1 && base.every((a, i) => after[i] === a);
            const isReplace = sameLength && differing.length === 1;
            switch (change.kind) {
              case "same":
                ok(isSame);
                break;
              case "appended":
                ok(isAppend && change.index === base.length);
                break;
              case "replaced":
                ok(isReplace && differing[0] === change.index);
                break;
              case "other":
                ok(!(isSame || isAppend || isReplace));
                break;
              default: {
                const _exhaustive: never = change;
                return _exhaustive;
              }
            }
            if (mode === "copy") equal(change.kind, "same");
            if (mode === "append")
              deepStrictEqual(change, { kind: "appended", index: base.length });
            if (mode === "replace" && base.length > 0) {
              deepStrictEqual(change, { kind: "replaced", index: at % base.length });
            }
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-REPAINT-02: annotationChangeRegion bounds every pixel a single change can reach, pictures over redactions included", () => {
    expect(() =>
      fc.assert(
        fc.property(
          fc.array(toyItemArb, { maxLength: 7 }),
          toyEditArb,
          fc.boolean(),
          (items, edit, redacted) => {
            const { before, after, footprints, tags } = toyScene(items, edit);
            const repaint = annotationChangeRegion({
              before,
              after,
              footprint: (annotation) => footprints.get(annotation) ?? null,
              redacted,
            });
            if (repaint.kind === "full") return;
            const a = paint({ annotations: before, footprints, tags, redacted });
            const b = paint({ annotations: after, footprints, tags, redacted });
            for (let i = 0; i < a.length; i += 1) {
              if (a[i] === b[i]) continue;
              const x = i % SIZE;
              const y = Math.floor(i / SIZE);
              const label = "pixel " + String(x) + "," + String(y) + " changed";
              equal(repaint.kind, "region", label);
              if (repaint.kind !== "region") return;
              const r = repaint.rect;
              ok(x >= r.x && y >= r.y && x < r.x + r.width && y < r.y + r.height, label);
            }
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-REPAINT-03: the region without redactions lies inside the region with them, and a full repaint means the list change was not one edit", () => {
    expect(() =>
      fc.assert(
        fc.property(fc.array(toyItemArb, { maxLength: 7 }), toyEditArb, (items, edit) => {
          const { before, after, footprints } = toyScene(items, edit);
          const footprint = (annotation: ImageAnnotation) => footprints.get(annotation) ?? null;
          const plain = annotationChangeRegion({ before, after, footprint, redacted: false });
          const redacted = annotationChangeRegion({ before, after, footprint, redacted: true });
          equal(plain.kind, redacted.kind);
          equal(plain.kind === "full", annotationListChange(before, after).kind === "other");
          if (plain.kind !== "region" || redacted.kind !== "region") return;
          const p = plain.rect;
          const r = redacted.rect;
          ok(p.x >= r.x && p.y >= r.y);
          ok(p.x + p.width <= r.x + r.width && p.y + p.height <= r.y + r.height);
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-REPAINT-04: sameAnnotationControls is reflexive and symmetric, holds across moves of anything but a selected picture, and tells apart tool, transparency, order and the selected drawing's color", () => {
    expect(() =>
      fc.assert(
        fc.property(
          stateArb,
          fc.nat(),
          delta,
          delta,
          toolArb,
          colorArb,
          (s, pick, dx, dy, tool, color) => {
            ok(sameAnnotationControls(s, { ...s }));
            if (tool !== s.tool) ok(!sameAnnotationControls(s, { ...s, tool }));
            ok(!sameAnnotationControls(s, { ...s, transparent: !s.transparent }));
            const index = pick % Math.max(1, s.annotations.length);
            const target = s.annotations[index];
            if (target === undefined) return;
            const moved = replaceImageAnnotation(
              s,
              moveAnnotation({ annotation: target, dx, dy, geometry: s }),
            );
            if (!(isImageLayer(target) && target.id === s.selectedAnnotationId)) {
              ok(sameAnnotationControls(s, moved));
              ok(sameAnnotationControls(moved, s));
            }
            const otherIndex = (index + 1) % s.annotations.length;
            const other = s.annotations[otherIndex];
            if (other !== undefined && otherIndex !== index) {
              const swapped = {
                ...s,
                annotations: s.annotations.with(index, other).with(otherIndex, target),
              };
              ok(!sameAnnotationControls(s, swapped));
            }
            if (isStrokeAnnotation(target) && target.color !== color) {
              const selected = { ...s, selectedAnnotationId: target.id };
              const recolored = replaceImageAnnotation(selected, { ...target, color });
              ok(!sameAnnotationControls(selected, recolored));
            }
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it.fails("CEX-REPAINT-01: moving the selected picture keeps sameAnnotationControls true", () => {
    const picture: ImageLayer = {
      id: "a0",
      kind: "image",
      assetId: "asset",
      rect: { x: 0, y: 0, width: 0.02, height: 0.3469202819720177 },
      naturalWidth: 1,
      naturalHeight: 1,
      radius: 0,
    };
    const pinned: ImageDocumentState = {
      ...createInitialImageState(),
      crop: { x: 0, y: 0, width: 0.01, height: 0.01 },
      annotations: [picture],
      selectedAnnotationId: "a0",
    };
    const selectedPicture = stateArb.chain((s) =>
      layerArb("a0").map((layer) => ({ ...s, annotations: [layer], selectedAnnotationId: "a0" })),
    );
    expect(() =>
      fc.assert(
        fc.property(selectedPicture, delta, delta, (s, dx, dy) => {
          const [layer] = s.annotations;
          if (layer === undefined) throw new Error("no picture");
          const moved = replaceImageAnnotation(
            s,
            moveAnnotation({ annotation: layer, dx, dy, geometry: s }),
          );
          ok(sameAnnotationControls(s, moved));
        }),
        { ...RUNS, examples: [[pinned, 0, 0]] },
      ),
    ).not.toThrow();
  });

  it("INV-REPAINT-05: following planRedactionRepaint over any edit sequence gives the pixels of a full render", () => {
    expect(() =>
      fc.assert(
        fc.property(fc.array(boxEditArb, { maxLength: 12 }), (edits) => {
          let boxes: readonly RedactionFootprint[] = [];
          let grid: readonly number[] = fullRender(boxes);
          for (const edit of edits) {
            const next = applyBoxEdit(boxes, edit);
            grid = repaintBoxes(grid, deepFreeze(boxes), deepFreeze(next));
            boxes = next;
            deepStrictEqual(grid, fullRender(boxes));
          }
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-REPAINT-06: the plan is none exactly when the boxes read the same, and a partial plan re-runs in-range boxes in order, an added box included, over rects boxes wrote", () => {
    expect(() =>
      fc.assert(
        fc.property(fc.array(footprintArb, { maxLength: 8 }), boxEditArb, (previous, edit) => {
          const next = applyBoxEdit(previous, edit);
          const plan = planRedactionRepaint({ previous, next });
          const keysEqual = isDeepStrictEqual(
            previous.map((b) => b.key),
            next.map((b) => b.key),
          );
          equal(plan.kind === "none", keysEqual);
          equal(planRedactionRepaint({ previous, next: previous }).kind, "none");
          if (plan.kind !== "partial") return;
          plan.reapply.forEach((index, i) => {
            ok(index >= 0 && index < next.length);
            if (i > 0) ok(index > (plan.reapply[i - 1] ?? -1));
          });
          const writes = [...previous, ...next].map((b) => b.write);
          for (const rect of plan.region) {
            ok(writes.some((w) => isDeepStrictEqual(w, rect)));
          }
          const appended =
            next.length === previous.length + 1 && !previous.some((b) => b.key === edit.box.key);
          if (appended) ok(plan.reapply.includes(next.length - 1));
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-REPAINT-07: swapping two kept boxes with different keys always repaints in full", () => {
    expect(() =>
      fc.assert(
        fc.property(
          fc.array(footprintArb, { minLength: 2, maxLength: 8 }),
          fc.nat(),
          fc.nat(),
          (boxes, i, j) => {
            const a = i % boxes.length;
            const b = j % boxes.length;
            const first = boxes[a];
            const second = boxes[b];
            if (first === undefined || second === undefined || first.key === second.key) return;
            const swapped = boxes.with(a, second).with(b, first);
            deepStrictEqual(planRedactionRepaint({ previous: boxes, next: swapped }), {
              kind: "full",
            });
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });
});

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

describe("frame backgrounds (image/background.ts, frameBackground)", () => {
  it("INV-BG-01: blobStops fades the blob's own color from its opacity to nothing over six ordered stops", () => {
    expect(() =>
      fc.assert(
        fc.property(blobArb, (blob) => {
          const stops = blobStops(blob);
          deepStrictEqual(
            stops.map((s) => s.offset),
            [0, 0.2, 0.4, 0.6, 0.8, 1],
          );
          const parsed = stops.map((s) => {
            const m = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(s.color);
            if (m === null) throw new Error("not rgba: " + s.color);
            return { rgb: [Number(m[1]), Number(m[2]), Number(m[3])], alpha: Number(m[4]) };
          });
          for (const stop of parsed) deepStrictEqual(stop.rgb, hexToRgb(blob.color));
          const alphas = parsed.map((s) => s.alpha);
          ok(Math.abs((alphas[0] ?? Number.NaN) - blob.opacity) <= 5e-4);
          equal(alphas.at(-1), 0);
          alphas.forEach((alpha, i) => {
            if (i > 0) ok(alpha <= (alphas[i - 1] ?? Number.NaN));
          });
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-BG-02: canvasBackgroundCss stacks one radial layer per blob with the last painted on top, then the base, each at its blob's place and color", () => {
    const meshArb = fc.record({ base: hexArb, blobs: fc.array(blobArb, { maxLength: 5 }) });
    const layerPattern =
      /radial-gradient\(([\d.]+)% ([\d.]+)% at ([\d.]+)% ([\d.]+)%, rgba\((\d+), (\d+), (\d+),/g;
    expect(() =>
      fc.assert(
        fc.property(meshArb, hexArb, (mesh, solid) => {
          const background: CanvasBackground = { kind: "mesh", ...mesh };
          const css = canvasBackgroundCss(background);
          ok(css.endsWith(mesh.base));
          const layers = [...css.matchAll(layerPattern)];
          equal(layers.length, mesh.blobs.length);
          const topFirst = mesh.blobs.toReversed();
          layers.forEach((m, i) => {
            const blob = topFirst[i];
            if (blob === undefined) throw new Error("missing blob");
            [blob.rx, blob.ry, blob.x, blob.y].forEach((v, k) =>
              ok(Math.abs(Number(m[k + 1]) - v * 100) <= 5e-4),
            );
            deepStrictEqual([Number(m[5]), Number(m[6]), Number(m[7])], hexToRgb(blob.color));
          });
          equal(canvasBackgroundCss({ kind: "solid", color: solid }), solid);
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-BG-03: gradientLine runs through the center along the angle and is just long enough that the corners get the first and last stops", () => {
    expect(() =>
      fc.assert(
        fc.property(fc.double({ min: -720, max: 720, noNaN: true }), boxSizeArb, (angle, size) => {
          const l = gradientLine(angle, size);
          const eps = 1e-9 * Math.max(size.width, size.height);
          ok(Math.abs((l.x0 + l.x1) / 2 - size.width / 2) <= eps);
          ok(Math.abs((l.y0 + l.y1) / 2 - size.height / 2) <= eps);
          const length = Math.hypot(l.x1 - l.x0, l.y1 - l.y0);
          const radians = (angle * Math.PI) / 180;
          const ux = Math.sin(radians);
          const uy = -Math.cos(radians);
          ok(Math.abs(l.x1 - l.x0 - ux * length) <= eps);
          ok(Math.abs(l.y1 - l.y0 - uy * length) <= eps);
          const corners = [
            { x: 0, y: 0 },
            { x: size.width, y: 0 },
            { x: 0, y: size.height },
            { x: size.width, y: size.height },
          ];
          const along = corners.map((c) => (c.x - l.x0) * ux + (c.y - l.y0) * uy);
          ok(Math.abs(Math.min(...along)) <= eps);
          ok(Math.abs(Math.max(...along) - length) <= eps);
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-BG-04: gradientLine repeats every 360 degrees and swaps its ends at 180", () => {
    expect(() =>
      fc.assert(
        fc.property(fc.double({ min: -360, max: 360, noNaN: true }), boxSizeArb, (angle, size) => {
          const eps = 1e-9 * Math.max(size.width, size.height);
          const same = (a: number, b: number) => Math.abs(a - b) <= eps;
          const l = gradientLine(angle, size);
          const turned = gradientLine(angle + 360, size);
          const reversed = gradientLine(angle + 180, size);
          ok(same(turned.x0, l.x0) && same(turned.y0, l.y0));
          ok(same(turned.x1, l.x1) && same(turned.y1, l.y1));
          ok(same(reversed.x0, l.x1) && same(reversed.y0, l.y1));
          ok(same(reversed.x1, l.x0) && same(reversed.y1, l.y0));
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-BG-05: a preset frame paints its preset whatever the custom fields say, and the custom one paints those fields in order", () => {
    expect(() =>
      fc.assert(
        fc.property(frameArb, frameArb, (frame, other) => {
          const background = frameBackground(frame);
          equal(frameBackgroundCss(frame), canvasBackgroundCss(background));
          if (frame.preset !== "custom") {
            equal(background, BACKGROUND_PRESETS[frame.preset].background);
            const { customMode, customColor, customColorEnd, customAngle } = other;
            const recustomized = { ...frame, customMode, customColor, customColorEnd, customAngle };
            equal(frameBackground(recustomized), background);
            return;
          }
          if (frame.customMode === "solid") {
            deepStrictEqual(background, { kind: "solid", color: frame.customColor });
            return;
          }
          equal(
            frameBackgroundCss(frame),
            "linear-gradient(" +
              String(frame.customAngle) +
              "deg, " +
              frame.customColor +
              " 0%, " +
              frame.customColorEnd +
              " 100%)",
          );
        }),
        RUNS,
      ),
    ).not.toThrow();
  });
});
