import * as fc from "fast-check";
import {
  addImageRedaction,
  addRedaction,
  baseImageShift,
  clamp,
  clampNormalizedRect,
  clampViewport,
  clampViewportZoom,
  computeImageLayout,
  coverPixels,
  createInitialImageState,
  createRedaction,
  cropFromCenter,
  cropToCenter,
  croppedPixelSize,
  DEFAULT_FRAME_CONFIG,
  dotGridSpacing,
  dragRect,
  exportFileName,
  exportFormatInfo,
  flipGeometryX,
  flipImage,
  frameBackground,
  FULL_RECT,
  imageCropPixels,
  imageLayoutsEqual,
  intersectRects,
  MAX_VIEWPORT_ZOOM,
  MIN_RECT_SIZE,
  MIN_VIEWPORT_ZOOM,
  minViewRectSize,
  nudgeCrop,
  orientationMatrix,
  orientedSize,
  orientRect,
  pinchViewport,
  rectFromPoints,
  redactionCellSize,
  removeImageRedaction,
  removeRedaction,
  resetImageTransform,
  resolveExportBackground,
  rotateGeometryCw,
  rotateImage,
  rotateRectCw,
  SAFE_CANVAS_PIXELS,
  sameRect,
  scaleLayoutToFitArea,
  scaleToFitArea,
  scaleToFitEdge,
  setImageCrop,
  sourceRectToView,
  stageMaxZoom,
  suggestedFrameSize,
  unionPixelRects,
  unorientRect,
  updateImageFrame,
  updateRedaction,
  viewRectToCanvasPixels,
  viewRectToSource,
  wheelZoomFactor,
  zoomViewportAt,
  type BackgroundPreset,
  type FrameConfig,
  type ImageDocumentState,
  type ImageExportFormat,
  type ImageGeometry,
  type ImageRotation,
  type NormalizedRect,
  type PixelRect,
  type RectHandle,
  type RedactionBox,
  type Viewport,
} from "../../src/index";
import { counterexample, law } from "./law";

const ROTATIONS: readonly ImageRotation[] = [0, 90, 180, 270];
const HANDLES: readonly RectHandle[] = ["move", "n", "s", "e", "w", "ne", "nw", "se", "sw"];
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
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

const closeTo = (a: number, b: number, digits: number): boolean =>
  a === b || Math.abs(a - b) < 10 ** -digits / 2;

const coord = fc.double({ min: -2, max: 2, noNaN: true });
const edgy = fc.oneof(
  coord,
  fc.constantFrom(
    0,
    -0,
    1,
    -1,
    0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ),
);
const rawRect = fc.record({ x: edgy, y: edgy, width: edgy, height: edgy });
const validRect = rawRect.map((rect) => clampNormalizedRect(rect));
const rotationArb = fc.constantFrom(...ROTATIONS);
const geometryArb: fc.Arbitrary<ImageGeometry> = fc.record({
  crop: validRect,
  rotation: rotationArb,
  flipX: fc.boolean(),
});
const pixels = fc.integer({ min: 1, max: 8000 });
const sizeArb = fc.record({ width: pixels, height: pixels });
/** Sources around the iOS canvas limit (4096 x 4096), where rounding decides whether a scale fits. */
const bigSourceArb = fc.record({
  width: fc.integer({ min: 2500, max: 6500 }),
  height: fc.integer({ min: 2500, max: 6500 }),
});
const frameArb: fc.Arbitrary<FrameConfig> = fc
  .record({
    enabled: fc.boolean(),
    padding: fc.integer({ min: 0, max: 512 }),
    radius: fc.integer({ min: 0, max: 256 }),
    shadow: fc.boolean(),
  })
  .map((patch) => ({ ...DEFAULT_FRAME_CONFIG, ...patch }));
const redactionArb: fc.Arbitrary<RedactionBox> = fc
  .record({
    id: fc.constantFrom("a", "b", "c", "d", "e"),
    rect: rawRect,
    style: fc.constantFrom("blackout" as const, "blur" as const, "pixelate" as const),
    intensity: fc.double({ min: -1, max: 2 }),
  })
  .map((args) => createRedaction(args));
const redactionListArb = fc
  .array(redactionArb, { maxLength: 6 })
  .map((list) => list.reduce<readonly RedactionBox[]>((acc, r) => addRedaction(acc, r), []));

function inUnitSquare(rect: NormalizedRect, slack = 0): boolean {
  return (
    rect.x >= -slack &&
    rect.y >= -slack &&
    rect.x + rect.width <= 1 + slack &&
    rect.y + rect.height <= 1 + slack
  );
}

function containsPixels(outer: PixelRect, inner: PixelRect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

function sameOrientation(a: ImageGeometry, b: ImageGeometry): boolean {
  return a.rotation === b.rotation && a.flipX === b.flipX && sameRect(a.crop, b.crop, 1e-12);
}

function edges(r: NormalizedRect): { w: number; e: number; n: number; s: number } {
  return { w: r.x, e: r.x + r.width, n: r.y, s: r.y + r.height };
}

function layoutOf(v: {
  source: { width: number; height: number };
  rotation: ImageRotation;
  padding: number;
}): ReturnType<typeof computeImageLayout> {
  return computeImageLayout({
    source: v.source,
    geometry: { crop: FULL_RECT, rotation: v.rotation, flipX: false },
    frame: { ...DEFAULT_FRAME_CONFIG, enabled: true, padding: v.padding },
  });
}

function same(p: PixelRect | null, q: PixelRect | null): boolean {
  return JSON.stringify(p) === JSON.stringify(q);
}

function sourceCrop(geometry: ImageGeometry): NormalizedRect {
  return viewRectToSource(FULL_RECT, geometry);
}

const tightCrop: ImageGeometry = {
  crop: { x: 0.45, y: 0.45, width: 0.1, height: 0.1 },
  rotation: 0,
  flipX: false,
};
const tightBox = { x: 0.46, y: 0.46, width: 0.05, height: 0.05 };
/** The redaction's view-space east edge before and after a west-handle drag of dx. */
const eastEdgesAfterWestDrag = (args: {
  geometry: ImageGeometry;
  source: NormalizedRect;
  dx: number;
  viewMin: boolean;
}): readonly [number, number] => {
  const { geometry, source, dx } = args;
  const before = sourceRectToView(source, geometry);
  const view = dragRect({
    rect: before,
    handle: "w",
    dx,
    dy: 0,
    ...(args.viewMin ? { minSize: minViewRectSize(geometry) } : {}),
  });
  const [resized] = updateRedaction(
    [createRedaction({ id: "r", rect: source, style: "blackout" })],
    "r",
    { rect: viewRectToSource(view, geometry) },
  );
  const after = sourceRectToView(resized?.rect ?? FULL_RECT, geometry);
  return [before.x + before.width, after.x + after.width];
};

function isFull(rect: NormalizedRect): boolean {
  return rect.x === 0 && rect.y === 0 && rect.width === 1 && rect.height === 1;
}

const point = fc.record({ x: edgy, y: edgy });

const delta = fc.double({ min: -1.5, max: 1.5, noNaN: true });

const side = fc.integer({ min: 2, max: 4000 });

const stepArb = fc.integer({ min: -50, max: 50 });

const aligned = fc
  .record({
    w: side,
    h: side,
    a: fc.double({ min: 0, max: 1, noNaN: true }),
    b: fc.double({ min: 0, max: 1, noNaN: true }),
    c: fc.double({ min: 0, max: 1, noNaN: true }),
    d: fc.double({ min: 0, max: 1, noNaN: true }),
  })
  .map(({ w, h, a, b, c, d }) => {
    const minW = Math.ceil(w * MIN_RECT_SIZE);
    const minH = Math.ceil(h * MIN_RECT_SIZE);
    const width = minW + Math.floor(a * (w - minW));
    const height = minH + Math.floor(b * (h - minH));
    const x = Math.floor(c * (w - width + 1));
    const y = Math.floor(d * (h - height + 1));
    return {
      w,
      h,
      px: { x: Math.min(x, w - width), y: Math.min(y, h - height), width, height },
    };
  });

const value = fc.record({
  center: fc.record({ x: coord, y: coord }),
  size: fc.record({ width: coord, height: coord }),
});

const pinned: ImageGeometry = {
  crop: { x: 0.3, y: 0, width: 0.4, height: 1 },
  rotation: 0,
  flipX: false,
};

const scaleArb = fc.double({ min: 0.001, max: 1, noNaN: true });

const reach = fc.double({ min: 1, max: 4, noNaN: true });

const expandedBounds = fc
  .record({ left: reach, top: reach, right: reach, bottom: reach })
  .map(({ left, top, right, bottom }) => ({
    x: -left,
    y: -top,
    width: 1 + left + right,
    height: 1 + top + bottom,
  }));

const piece = fc.record({
  rect: fc.record({
    x: coord,
    y: coord,
    width: fc.double({ min: 0, max: 3, noNaN: true }),
    height: fc.double({ min: 0, max: 3, noNaN: true }),
  }),
  radius: fc.option(fc.integer({ min: 0, max: 400 })),
});

const smallLayoutArb = fc.record({
  source: fc.record({
    width: fc.integer({ min: 1, max: 4 }),
    height: fc.integer({ min: 1, max: 4 }),
  }),
  rotation: fc.constantFrom<ImageRotation>(0, 90),
  padding: fc.constantFrom(0, 8),
});

const basePixelsArb = fc.record({
  x: fc.integer({ min: -200, max: 200 }),
  y: fc.integer({ min: -200, max: 200 }),
  width: fc.integer({ min: 1, max: 2000 }),
  height: fc.integer({ min: 1, max: 2000 }),
});

const viewRectArb = fc.record({
  x: coord,
  y: coord,
  width: fc.double({ min: 0, max: 3, noNaN: true }),
  height: fc.double({ min: 0, max: 3, noNaN: true }),
});

const margin = fc.integer({ min: 0, max: 50 });

const pixelRectOptionArb = fc.option(
  fc.record({
    x: fc.integer({ min: -100, max: 100 }),
    y: fc.integer({ min: -100, max: 100 }),
    width: fc.integer({ min: 0, max: 200 }),
    height: fc.integer({ min: 0, max: 200 }),
  }),
);

const intensityArb = fc.oneof(fc.double({ min: -1, max: 2, noNaN: true }), fc.constant(Number.NaN));

const edgePixelsArb = fc.integer({ min: 0, max: 20000 });

const hexArb = fc
  .integer({ min: 0, max: 0xffffff })
  .map((n) => `#${n.toString(16).padStart(6, "0")}`);

const lookArb = fc.record({
  preset: fc.constantFrom(...PRESETS),
  customMode: fc.constantFrom("solid" as const, "gradient" as const),
  customColor: hexArb,
  customColorEnd: hexArb,
  customAngle: fc.integer({ min: -720, max: 720 }),
});

const offset = fc.double({ min: -5000, max: 5000, noNaN: true });

const zoomIn = fc.double({ min: MIN_VIEWPORT_ZOOM, max: MAX_VIEWPORT_ZOOM, noNaN: true });

const viewportArb: fc.Arbitrary<Viewport> = fc.record({ zoom: zoomIn, x: offset, y: offset });

const viewPoint = fc.record({ x: offset, y: offset });

const stagePixels = fc.integer({ min: 1, max: 6000 });

const stageSize = fc.record({ width: stagePixels, height: stagePixels });

const zoomArb = fc.oneof(
  fc.double({ min: -10, max: 100 }),
  fc.constantFrom(0, Number.NaN, Number.POSITIVE_INFINITY),
);

const maxZoom = fc.double({ min: 0, max: 100, noNaN: true });

const finger = fc.record({
  x: fc.integer({ min: -3000, max: 3000 }),
  y: fc.integer({ min: -3000, max: 3000 }),
});

const anyViewport = fc.record({
  zoom: fc.double({ min: 0.01, max: 100, noNaN: true }),
  x: offset,
  y: offset,
});

const k = fc.oneof(
  fc.double({ min: 1e-4, max: 100, noNaN: true }),
  fc.constantFrom(0, -1, Number.NaN, Number.POSITIVE_INFINITY),
);

const wheelDelta = fc.double({ min: -1e4, max: 1e4, noNaN: true });

const anyValue = fc.oneof(
  fc.double(),
  fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
);

const bound = fc.double({ min: -1e6, max: 1e6, noNaN: true });

const redactionPatch = fc.record(
  {
    rect: rawRect,
    style: fc.constantFrom("blackout" as const, "blur" as const),
    intensity: fc.double({ min: -1, max: 2 }),
  },
  { requiredKeys: [] },
);

const n = fc.oneof(
  fc.double({ min: -1000, max: 1000 }),
  fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY),
);

const framePatch = fc.record(
  {
    padding: n,
    radius: n,
    enabled: fc.boolean(),
    shadow: fc.boolean(),
    preset: fc.constantFrom(...PRESETS),
  },
  { requiredKeys: [] },
);

export const laws = [
  law({
    id: "INV-GEO-01",
    claim: "orientRect and unorientRect are inverses for all eight orientations",
    arb: fc.tuple(validRect, rotationArb, fc.boolean()),
    holds: ([rect, rotation, flipX]) => {
      const orientation = { rotation, flipX };
      return (
        sameRect(unorientRect(orientRect(rect, orientation), orientation), rect, 1e-12) &&
        sameRect(orientRect(unorientRect(rect, orientation), orientation), rect, 1e-12)
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-GEO-02",
    claim: "orientationMatrix maps source pixels where orientRect maps the normalized rect",
    arb: fc.tuple(validRect, rotationArb, fc.boolean(), sizeArb),
    holds: ([rect, rotation, flipX, size]) => {
      const [a, b, c, d, e, f] = orientationMatrix({ rotation, flipX }, size);
      const corners = [
        [rect.x * size.width, rect.y * size.height],
        [(rect.x + rect.width) * size.width, (rect.y + rect.height) * size.height],
      ].map(([x = 0, y = 0]) => ({ x: a * x + c * y + e, y: b * x + d * y + f }));
      const oriented = orientedSize(size, rotation);
      const xs = corners.map((p) => p.x / oriented.width);
      const ys = corners.map((p) => p.y / oriented.height);
      const mapped = {
        x: Math.min(...xs),
        y: Math.min(...ys),
        width: Math.max(...xs) - Math.min(...xs),
        height: Math.max(...ys) - Math.min(...ys),
      };
      return sameRect(mapped, orientRect(rect, { rotation, flipX }), 1e-9);
    },
    numRuns: 200,
  }),
  law({
    id: "INV-GEO-03",
    claim: "sourceRectToView and viewRectToSource round-trip for any crop and orientation",
    arb: fc.tuple(validRect, geometryArb),
    holds: ([rect, geometry]) =>
      sameRect(viewRectToSource(sourceRectToView(rect, geometry), geometry), rect, 1e-9),
    numRuns: 200,
  }),
  law({
    id: "INV-GEO-04",
    claim: "rotateGeometryCw and flipGeometryX keep the crop on the same source pixels",
    arb: geometryArb,
    holds: (geometry) => {
      const before = sourceCrop(geometry);
      return (
        sameRect(sourceCrop(rotateGeometryCw(geometry)), before, 1e-9) &&
        sameRect(sourceCrop(flipGeometryX(geometry)), before, 1e-9)
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-GEO-05",
    claim: "rotateGeometryCw turns and flipGeometryX mirrors the view as the user sees it",
    arb: fc.tuple(validRect, geometryArb),
    holds: ([rect, geometry]) => {
      const view = sourceRectToView(rect, geometry);
      const mirrored = { ...view, x: 1 - view.x - view.width };
      return (
        sameRect(sourceRectToView(rect, rotateGeometryCw(geometry)), rotateRectCw(view), 1e-7) &&
        sameRect(sourceRectToView(rect, flipGeometryX(geometry)), mirrored, 1e-7)
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-GEO-06",
    claim:
      "turns and flips obey the dihedral laws (four turns, two flips, flip-turn-flip = three turns)",
    arb: geometryArb,
    holds: (geometry) => {
      const r1 = rotateGeometryCw(geometry);
      const r3 = rotateGeometryCw(rotateGeometryCw(r1));
      const r4 = rotateGeometryCw(r3);
      const ff = flipGeometryX(flipGeometryX(geometry));
      const frf = flipGeometryX(rotateGeometryCw(flipGeometryX(geometry)));
      return (
        sameOrientation(r4, geometry) && sameOrientation(ff, geometry) && sameOrientation(frf, r3)
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-GEO-07",
    claim:
      "turning or flipping a valid crop keeps it in the unit square with at least the minimum size",
    arb: geometryArb,
    holds: (geometry) =>
      [rotateGeometryCw(geometry), flipGeometryX(geometry)].every(
        ({ crop }) =>
          inUnitSquare(crop, 1e-12) &&
          crop.width >= MIN_RECT_SIZE - 1e-15 &&
          crop.height >= MIN_RECT_SIZE - 1e-15,
      ),
    numRuns: 200,
  }),
  law({
    id: "INV-GEO-08",
    claim:
      "intersectRects is commutative, contained in both inputs and null exactly when they don't overlap",
    arb: fc.tuple(validRect, validRect),
    holds: ([a, b]) => {
      const ab = intersectRects(a, b);
      const ba = intersectRects(b, a);
      const overlaps =
        Math.min(a.x + a.width, b.x + b.width) > Math.max(a.x, b.x) &&
        Math.min(a.y + a.height, b.y + b.height) > Math.max(a.y, b.y);
      if (ab === null || ba === null) return ab === ba && !overlaps;
      const inside = (outer: NormalizedRect) =>
        ab.x >= outer.x &&
        ab.y >= outer.y &&
        ab.x + ab.width <= outer.x + outer.width + 1e-12 &&
        ab.y + ab.height <= outer.y + outer.height + 1e-12;
      return overlaps && sameRect(ab, ba, 0) && inside(a) && inside(b);
    },
    numRuns: 200,
  }),
  law({
    id: "INV-GEO-09",
    claim: "rectFromPoints is symmetric in its points and stays inside its bounds",
    arb: fc.tuple(point, point, validRect),
    holds: ([a, b, within]) => {
      const r = rectFromPoints(a, b, within);
      return (
        sameRect(r, rectFromPoints(b, a, within), 0) &&
        r.width >= 0 &&
        r.height >= 0 &&
        r.x >= within.x &&
        r.y >= within.y &&
        r.x + r.width <= within.x + within.width + 1e-12 &&
        r.y + r.height <= within.y + within.height + 1e-12
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-GEO-10",
    claim: "dragRect keeps a valid rect valid and moves only the edges its handle names",
    arb: fc.tuple(validRect, fc.constantFrom(...HANDLES), delta, delta),
    holds: ([rect, handle, dx, dy]) => {
      const out = dragRect({ rect, handle, dx, dy });
      const eps = 1e-12;
      const before = edges(rect);
      const after = edges(out);
      const keptEdges =
        handle === "move"
          ? Math.abs(out.width - rect.width) <= eps && Math.abs(out.height - rect.height) <= eps
          : (["n", "s", "e", "w"] as const).every(
              (edge) => handle.includes(edge) || Math.abs(after[edge] - before[edge]) <= eps,
            );
      return (
        keptEdges &&
        inUnitSquare(out, eps) &&
        out.width >= MIN_RECT_SIZE - eps &&
        out.height >= MIN_RECT_SIZE - eps
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-GEO-11",
    claim:
      "nudgeCrop moves a pixel-aligned crop by exactly the nudge in whole pixels, keeps its size and undoes exactly",
    arb: fc.tuple(aligned, stepArb, stepArb),
    holds: ([{ w, h, px }, dx, dy]) => {
      const oriented = { width: w, height: h };
      const crop = { x: px.x / w, y: px.y / h, width: px.width / w, height: px.height / h };
      const moved = nudgeCrop({ crop, oriented, dxPixels: dx, dyPixels: dy });
      const back = nudgeCrop({ crop: moved, oriented, dxPixels: -dx, dyPixels: -dy });
      const room =
        px.x + dx >= 0 && px.x + px.width + dx <= w && px.y + dy >= 0 && px.y + px.height + dy <= h;
      const p0 = imageCropPixels(crop, oriented);
      const p1 = imageCropPixels(moved, oriented);
      const p2 = imageCropPixels(back, oriented);
      const exact =
        !room ||
        (p1.x === p0.x + dx &&
          p1.y === p0.y + dy &&
          p1.width === p0.width &&
          p1.height === p0.height &&
          JSON.stringify(p2) === JSON.stringify(p0));
      return (
        JSON.stringify(p0) === JSON.stringify(px) &&
        moved.width === crop.width &&
        moved.height === crop.height &&
        inUnitSquare(moved) &&
        exact
      );
    },
    numRuns: 200,
  }),
  // A 7 px wide image with the crop's left edge on a half pixel (x = 1.5 / 7, so 1.5 px, which
  // imageCropPixels rounds to 2). One right-arrow nudge adds 1 / 7, and (1.5 / 7 + 1 / 7) * 7 is
  // 2.4999999999999996, which rounds back to 2: the exported crop does not move, and the next
  // press jumps 2 px. nudgeCrop never snaps the crop to the pixel grid it claims to move on.
  counterexample({
    id: "CEX-GEO-03",
    claim: "a 1 px nudgeCrop moves the crop's pixel rect by exactly 1 px",
    arb: fc.tuple(
      fc.integer({ min: 2, max: 64 }),
      fc.integer({ min: 0, max: 126 }),
      fc.integer({ min: 1, max: 63 }),
      fc.constantFrom(-1, 1),
    ),
    holds: ([size, halfPixels, widthPixels, dxPixels], check) => {
      const left = halfPixels / 2;
      const room = left + dxPixels >= 0 && left + Math.max(0, dxPixels) + widthPixels <= size;
      const oriented = { width: size, height: size };
      const crop = { x: left / size, y: 0, width: widthPixels / size, height: 1 };
      const before = imageCropPixels(crop, oriented);
      const after = imageCropPixels(nudgeCrop({ crop, oriented, dxPixels, dyPixels: 0 }), oriented);
      check(!room || after.x - before.x === dxPixels);
    },
    pin: [7, 3, 3, 1] satisfies [number, number, number, number],
    numRuns: 300,
  }),
  law({
    id: "INV-GEO-12",
    claim: "cropFromCenter always returns a valid crop and round-trips cropToCenter",
    arb: fc.tuple(value, validRect),
    holds: ([v, crop]) => {
      const fromAny = cropFromCenter(v);
      return (
        inUnitSquare(fromAny) &&
        fromAny.width >= MIN_RECT_SIZE &&
        fromAny.height >= MIN_RECT_SIZE &&
        sameRect(cropFromCenter(cropToCenter(crop)), crop, 2e-6)
      );
    },
    numRuns: 200,
  }),
  // Redaction box (source x 0.1..0.9) wider than a crop of x 0.3..0.7, so its view rect is
  // { x: -0.5, width: 2 }. A pure vertical move (dx 0, dy 0.1) pins its view x to 1 - 2 = -1 and
  // the stored source rect jumps from x 0.1 to x 0 (10% of the image), hidden until uncropped.
  law({
    id: "INV-GEO-13",
    claim: "a vertical drag of a redaction never shifts it horizontally in the view",
    arb: fc.tuple(geometryArb, validRect, fc.double({ min: -1, max: 1, noNaN: true })),
    holds: ([geometry, source, dy], check) => {
      const before = sourceRectToView(source, geometry);
      const view = dragRect({ rect: before, handle: "move", dx: 0, dy });
      const [moved] = updateRedaction(
        [createRedaction({ id: "r", rect: source, style: "blackout" })],
        "r",
        { rect: viewRectToSource(view, geometry) },
      );
      const after = sourceRectToView(moved?.rect ?? FULL_RECT, geometry);
      check(closeTo(after.x, before.x, 9), "after.x close to before.x");
      check(closeTo(after.width, before.width, 9), "after.width close to before.width");
    },
    pins: [[pinned, { x: 0.1, y: 0.4, width: 0.8, height: 0.1 }, 0.1]] satisfies [
      ImageGeometry,
      NormalizedRect,
      number,
    ][],
    numRuns: 300,
  }),
  // Crop 0.45..0.55 (10% of the image), redaction source x 0.46..0.51. Dragging its west handle
  // by dx 0.45 stops at the view-space minimum (0.01 of the view = 0.001 of the source), then
  // createRedaction re-applies MIN_RECT_SIZE in source space and grows it east: 0.51 -> 0.515.
  counterexample({
    id: "CEX-GEO-02",
    claim:
      "dragging a redaction's west handle with dragRect's default minimum never moves its east edge",
    arb: fc.tuple(geometryArb, validRect, fc.double({ min: -1, max: 1, noNaN: true })),
    holds: ([geometry, source, dx], check) => {
      const [before, after] = eastEdgesAfterWestDrag({ geometry, source, dx, viewMin: false });
      check(closeTo(after, before, 9), "after close to before");
    },
    pin: [tightCrop, tightBox, 0.45] satisfies [ImageGeometry, NormalizedRect, number],
    numRuns: 300,
  }),
  law({
    id: "INV-GEO-14",
    claim:
      "dragging a redaction's west handle with minViewRectSize (the editor's path) never moves its east edge",
    arb: fc.tuple(geometryArb, validRect, fc.double({ min: -1, max: 1, noNaN: true })),
    holds: ([geometry, source, dx], check) => {
      const [before, after] = eastEdgesAfterWestDrag({ geometry, source, dx, viewMin: true });
      check(closeTo(after, before, 9), "after close to before");
    },
    pins: [[tightCrop, tightBox, 0.45]] satisfies [ImageGeometry, NormalizedRect, number][],
    numRuns: 300,
  }),
  law({
    id: "INV-LAYOUT-01",
    claim: "imageCropPixels is a whole-pixel rect of at least 1x1 inside the oriented image",
    arb: fc.tuple(validRect, sizeArb),
    holds: ([crop, size]) => {
      const p = imageCropPixels(crop, size);
      return (
        [p.x, p.y, p.width, p.height].every(Number.isInteger) &&
        p.width >= 1 &&
        p.height >= 1 &&
        containsPixels({ x: 0, y: 0, ...size }, p)
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-LAYOUT-02",
    claim:
      "computeImageLayout nests image in content in output, caps the radius and gates shadow and hairline on padding",
    arb: fc.tuple(sizeArb, geometryArb, frameArb, fc.double({ min: 0.01, max: 1, noNaN: true })),
    holds: ([source, geometry, frame, scale]) => {
      const layout = computeImageLayout({ source, geometry, frame, scale });
      const padding = frame.enabled ? Math.round(frame.padding * scale) : 0;
      const { image, content, output } = layout;
      return (
        sameRect(content, image, 0) &&
        output.width === content.width + 2 * padding &&
        output.height === content.height + 2 * padding &&
        content.x === padding &&
        content.y === padding &&
        layout.radius >= 0 &&
        layout.radius * 2 <= Math.min(image.width, image.height) &&
        layout.baseRadius === 0 &&
        (layout.shadow !== null) === (frame.enabled && frame.shadow && padding > 0) &&
        layout.hairline > 0 === (frame.enabled && padding > 0)
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-LAYOUT-03",
    claim: "at scale 1 without a frame the output is exactly croppedPixelSize",
    arb: fc.tuple(sizeArb, geometryArb),
    holds: ([source, geometry]) => {
      const { output } = computeImageLayout({ source, geometry, frame: DEFAULT_FRAME_CONFIG });
      const cropped = croppedPixelSize(source, geometry);
      return output.width === cropped.width && output.height === cropped.height;
    },
    numRuns: 200,
  }),
  law({
    id: "INV-LAYOUT-04",
    claim: "shrinking the scale never grows the output or the image",
    arb: fc.tuple(sizeArb, geometryArb, frameArb, scaleArb, scaleArb),
    holds: ([source, geometry, frame, s1, s2]) => {
      const [lo, hi] = s1 <= s2 ? [s1, s2] : [s2, s1];
      const a = computeImageLayout({ source, geometry, frame, scale: lo });
      const b = computeImageLayout({ source, geometry, frame, scale: hi });
      return (
        a.output.width <= b.output.width &&
        a.output.height <= b.output.height &&
        a.image.width <= b.image.width &&
        a.image.height <= b.image.height
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-LAYOUT-05",
    claim:
      "an expanded composition contains the base image, drops the outer radius and keeps one shadow shape per piece",
    arb: fc.tuple(
      sizeArb,
      geometryArb,
      frameArb,
      expandedBounds,
      fc.array(piece, { maxLength: 4 }),
    ),
    holds: ([source, geometry, frame, bounds, pieces]) => {
      const layout = computeImageLayout({ source, geometry, frame, bounds, pieces });
      const shapesOk =
        layout.shadow === null
          ? layout.shadowShapes.length === 0
          : layout.shadowShapes.length === pieces.length &&
            layout.shadowShapes.every(
              (s) =>
                s.radius >= 0 && s.radius * 2 <= Math.max(0, Math.min(s.rect.width, s.rect.height)),
            );
      return (
        containsPixels(layout.content, layout.image) &&
        layout.radius === 0 &&
        layout.hairline === 0 &&
        layout.baseRadius * 2 <= Math.min(layout.image.width, layout.image.height) &&
        layout.output.width === layout.content.width + 2 * layout.content.x &&
        shapesOk
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-LAYOUT-06",
    claim:
      "imageLayoutsEqual is reflexive on recomputation and symmetric, and equal layouts have no base shift",
    arb: fc.tuple(smallLayoutArb, smallLayoutArb),
    holds: ([va, vb]) => {
      const a = layoutOf(va);
      const b = layoutOf(vb);
      const equal = imageLayoutsEqual(a, b);
      const shift = baseImageShift(a, b);
      return (
        imageLayoutsEqual(a, layoutOf(va)) &&
        equal === imageLayoutsEqual(b, a) &&
        (!equal || (shift !== null && shift.x === 0 && shift.y === 0))
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-LAYOUT-07",
    claim: "baseImageShift is antisymmetric and composes along a chain of composition changes",
    arb: fc.tuple(sizeArb, geometryArb, frameArb, expandedBounds, expandedBounds, expandedBounds),
    holds: ([source, geometry, frame, b1, b2, b3]) => {
      const [l1, l2, l3] = [b1, b2, b3].map((bounds) =>
        computeImageLayout({ source, geometry, frame, bounds }),
      );
      if (l1 === undefined || l2 === undefined || l3 === undefined) return false;
      const s12 = baseImageShift(l1, l2);
      const s21 = baseImageShift(l2, l1);
      const s23 = baseImageShift(l2, l3);
      const s13 = baseImageShift(l1, l3);
      if (s12 === null || s21 === null || s23 === null || s13 === null) return false;
      return (
        s12.x === -s21.x && s12.y === -s21.y && s12.x + s23.x === s13.x && s12.y + s23.y === s13.y
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-LAYOUT-08",
    claim: "scaleToFitEdge returns a scale in (0, 1] whose rounded size fits the edge",
    arb: fc.tuple(
      fc.integer({ min: 1, max: 40000 }),
      fc.integer({ min: 1, max: 40000 }),
      fc.integer({ min: 1, max: 8000 }),
    ),
    holds: ([width, height, edge]) => {
      const s = scaleToFitEdge({ width, height }, edge);
      return (
        s > 0 &&
        s <= 1 &&
        Math.max(Math.round(width * s), Math.round(height * s)) <= edge &&
        (s === 1) === Math.max(width, height) <= edge
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-LAYOUT-09",
    claim: "coverPixels stays inside the image and covers every pixel the rect touches",
    arb: fc.tuple(validRect, sizeArb),
    holds: ([rect, size]) => {
      const p = coverPixels(rect, size);
      return (
        containsPixels({ x: 0, y: 0, ...size }, p) &&
        p.x <= rect.x * size.width &&
        p.y <= rect.y * size.height &&
        p.x + p.width >= Math.min(size.width, (rect.x + rect.width) * size.width) &&
        p.y + p.height >= Math.min(size.height, (rect.y + rect.height) * size.height)
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-LAYOUT-10",
    claim: "viewRectToCanvasPixels stays on the canvas and a larger margin never covers less",
    arb: fc.tuple(viewRectArb, basePixelsArb, sizeArb, margin, margin),
    holds: ([v, b, size, m1, m2]) => {
      const [lo, hi] = m1 <= m2 ? [m1, m2] : [m2, m1];
      const small = viewRectToCanvasPixels({ view: v, base: b, margin: lo, size });
      const big = viewRectToCanvasPixels({ view: v, base: b, margin: hi, size });
      const canvas = { x: 0, y: 0, ...size };
      if (small === null) return big === null || (containsPixels(canvas, big) && big.width > 0);
      return (
        big !== null &&
        containsPixels(canvas, small) &&
        containsPixels(big, small) &&
        small.width > 0 &&
        small.height > 0
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-LAYOUT-11",
    claim: "unionPixelRects is commutative and associative, has null as identity and contains both",
    arb: fc.tuple(pixelRectOptionArb, pixelRectOptionArb, pixelRectOptionArb),
    holds: ([a, b, c]) => {
      const ab = unionPixelRects(a, b);
      const contains =
        ab === null ||
        ((a === null || containsPixels(ab, a)) && (b === null || containsPixels(ab, b)));
      return (
        same(ab, unionPixelRects(b, a)) &&
        same(unionPixelRects(ab, c), unionPixelRects(a, unionPixelRects(b, c))) &&
        same(unionPixelRects(a, null), a) &&
        contains
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-LAYOUT-12",
    claim: "redactionCellSize is at least 2 and never shrinks as intensity or the long edge grows",
    arb: fc.tuple(intensityArb, intensityArb, edgePixelsArb, edgePixelsArb),
    holds: ([i1, i2, e1, e2]) => {
      const t1 = Number.isNaN(i1) ? 0 : i1;
      const t2 = Number.isNaN(i2) ? 0 : i2;
      const [iLo, iHi] = t1 <= t2 ? [i1, i2] : [i2, i1];
      const [eLo, eHi] = e1 <= e2 ? [e1, e2] : [e2, e1];
      const lo = redactionCellSize({ intensity: iLo, imageLongEdge: eLo });
      const hi = redactionCellSize({ intensity: iHi, imageLongEdge: eHi });
      return Number.isInteger(lo) && lo >= 2 && lo <= hi;
    },
    numRuns: 200,
  }),
  law({
    id: "INV-LAYOUT-13",
    claim:
      "suggestedFrameSize stays in range, grows with the image and survives updateImageFrame unchanged",
    arb: fc.tuple(sizeArb, sizeArb),
    holds: ([a, b]) => {
      const sa = suggestedFrameSize(a);
      const sb = suggestedFrameSize(b);
      const [small, big] =
        Math.max(a.width, a.height) <= Math.max(b.width, b.height) ? [sa, sb] : [sb, sa];
      const frame = updateImageFrame(createInitialImageState(), sa).frame;
      return (
        sa.padding >= 24 &&
        sa.padding <= 400 &&
        sa.radius >= 8 &&
        sa.radius <= 120 &&
        small.padding <= big.padding &&
        small.radius <= big.radius &&
        frame.padding === sa.padding &&
        frame.radius === sa.radius
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-LAYOUT-14",
    claim:
      "exportFileName swaps the last extension for -edited.<format extension> and never leaves the base empty",
    arb: fc.tuple(fc.string({ maxLength: 12 }), fc.constantFrom(...FORMATS)),
    holds: ([name, format]) => {
      const out = exportFileName(name, format);
      const suffix = `-edited.${exportFormatInfo(format).extension}`;
      const dot = name.lastIndexOf(".");
      const base = dot >= 0 ? name.slice(0, dot) : name;
      return out === `${base === "" ? "image" : base}${suffix}`;
    },
    numRuns: 200,
  }),
  law({
    id: "INV-LAYOUT-15",
    claim:
      "resolveExportBackground never leaves an alpha-less format transparent and paints a visible frame unless transparency was asked for",
    arb: fc.tuple(frameArb, lookArb, fc.boolean(), fc.constantFrom(...FORMATS)),
    holds: ([base, look, transparent, format], check) => {
      for (const p of PRESETS) {
        for (const on of [false, true]) {
          for (const clear of [false, true]) {
            for (const fmt of FORMATS) {
              const r = resolveExportBackground({
                frame: { ...DEFAULT_FRAME_CONFIG, preset: p, enabled: on },
                transparent: clear,
                format: fmt,
              });
              const shown = on && p !== "none";
              const withAlpha = exportFormatInfo(fmt).alpha;
              check.equal(
                { preset: p, enabled: on, transparent: clear, format: fmt, kind: r.kind },
                {
                  preset: p,
                  enabled: on,
                  transparent: clear,
                  format: fmt,
                  kind:
                    shown && (!clear || !withAlpha) ? "frame" : withAlpha ? "transparent" : "matte",
                },
              );
            }
          }
        }
      }
      const frame: FrameConfig = { ...base, ...look };
      const result = resolveExportBackground({ frame, transparent, format });
      const alpha = exportFormatInfo(format).alpha;
      const visibleFrame = frame.enabled && frame.preset !== "none";
      check.equal(
        result,
        visibleFrame && (!transparent || !alpha)
          ? { kind: "frame", background: frameBackground(frame) }
          : { kind: alpha ? "transparent" : "matte" },
      );
      check(alpha || result.kind !== "transparent");
    },
    numRuns: 200,
  }),
  // 4098x4095 is just over SAFE_CANVAS_PIXELS (16,781,310 px). scaleToFitArea gives 0.99988, and
  // computeImageLayout rounds 4097.5 and 4094.5 back up to 4098x4095, so the export's iOS retry
  // (exportImageBlob in apps/web render.ts) asks for the same oversized canvas and fails again.
  counterexample({
    id: "CEX-LAYOUT-01",
    claim: "the layout at scaleToFitArea's scale fits under the canvas area limit",
    arb: fc.tuple(bigSourceArb, rotationArb, frameArb),
    holds: ([source, rotation, frame], check) => {
      const geometry: ImageGeometry = { crop: FULL_RECT, rotation, flipX: false };
      const full = computeImageLayout({ source, geometry, frame });
      const scale = scaleToFitArea(full.output, SAFE_CANVAS_PIXELS);
      const { output } = computeImageLayout({ source, geometry, frame, scale });
      check(
        output.width * output.height <= SAFE_CANVAS_PIXELS,
        "output.width * output.height <= SAFE_CANVAS_PIXELS",
      );
    },
    pin: [{ width: 4098, height: 4095 }, 0, DEFAULT_FRAME_CONFIG] satisfies [
      { width: number; height: number },
      ImageRotation,
      FrameConfig,
    ],
    numRuns: 300,
  }),
  law({
    id: "INV-LAYOUT-16",
    claim:
      "for a full, unflipped crop with no picture layers, the layout at scaleLayoutToFitArea's scale (the export's fallback) fits under the canvas area limit, within 3 px of the exact scale",
    arb: fc.tuple(bigSourceArb, rotationArb, frameArb),
    holds: ([source, rotation, frame], check) => {
      const geometry: ImageGeometry = { crop: FULL_RECT, rotation, flipX: false };
      const layoutAt = (scale: number) => computeImageLayout({ source, geometry, frame, scale });
      const full = layoutAt(1).output;
      const exact = scaleToFitArea(full, SAFE_CANVAS_PIXELS);
      const scale = scaleLayoutToFitArea({ layoutAt, maxPixels: SAFE_CANVAS_PIXELS });
      const { output } = layoutAt(scale);
      check(
        output.width * output.height <= SAFE_CANVAS_PIXELS,
        "output.width * output.height <= SAFE_CANVAS_PIXELS",
      );
      check(
        scale >= exact - 3 / Math.max(full.width, full.height),
        "scale >= exact - 3 / Math.max(full.width, full.height)",
      );
    },
    pins: [
      [{ width: 4098, height: 4095 }, 0, DEFAULT_FRAME_CONFIG],
      [{ width: 3900, height: 4138 }, 0, { ...DEFAULT_FRAME_CONFIG, enabled: true, padding: 40 }],
    ] satisfies [{ width: number; height: number }, ImageRotation, FrameConfig][],
    numRuns: 300,
  }),
  law({
    id: "INV-VIEW-01",
    claim: "clampViewportZoom is total, inside [min, max], idempotent and monotone",
    arb: fc.tuple(zoomArb, zoomArb, maxZoom),
    holds: ([z1, z2, max]) => {
      const c1 = clampViewportZoom(z1, max);
      const lo = Number.isNaN(z1) ? Number.NEGATIVE_INFINITY : z1;
      const hi = Number.isNaN(z2) ? Number.NEGATIVE_INFINITY : z2;
      const monotone =
        lo > hi || Number.isNaN(z1) || Number.isNaN(z2) || c1 <= clampViewportZoom(z2, max);
      return (
        c1 >= MIN_VIEWPORT_ZOOM &&
        c1 <= Math.max(MIN_VIEWPORT_ZOOM, max) &&
        clampViewportZoom(c1, max) === c1 &&
        monotone
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-VIEW-02",
    claim: "zoomViewportAt keeps the image point under the anchor fixed",
    arb: fc.tuple(viewportArb, fc.double({ min: 0.01, max: 100, noNaN: true }), viewPoint),
    holds: ([viewport, zoom, anchor]) => {
      const out = zoomViewportAt({ viewport, zoom, anchor });
      return (
        out.zoom >= MIN_VIEWPORT_ZOOM &&
        out.zoom <= MAX_VIEWPORT_ZOOM &&
        Math.abs((anchor.x - out.x) / out.zoom - (anchor.x - viewport.x) / viewport.zoom) < 1e-6 &&
        Math.abs((anchor.y - out.y) / out.zoom - (anchor.y - viewport.y) / viewport.zoom) < 1e-6
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-VIEW-03",
    claim: "zooming back to the old zoom at the same anchor restores the viewport",
    arb: fc.tuple(viewportArb, zoomIn, viewPoint),
    holds: ([viewport, zoom, anchor]) => {
      const there = zoomViewportAt({ viewport, zoom, anchor });
      const back = zoomViewportAt({ viewport: there, zoom: viewport.zoom, anchor });
      return (
        back.zoom === viewport.zoom &&
        Math.abs(back.x - viewport.x) < 1e-6 &&
        Math.abs(back.y - viewport.y) < 1e-6
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-VIEW-04",
    claim:
      "pinchViewport keeps the start midpoint's image point under the current midpoint and is the identity for unmoved fingers",
    arb: fc.tuple(viewportArb, finger, finger, finger, finger),
    holds: ([start, a, b, c, d]) => {
      const out = pinchViewport({ start, from: [a, b], to: [c, d] });
      const still = pinchViewport({ start, from: [a, b], to: [a, b] });
      const m0 = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const m1 = { x: (c.x + d.x) / 2, y: (c.y + d.y) / 2 };
      return (
        out.zoom >= MIN_VIEWPORT_ZOOM &&
        out.zoom <= MAX_VIEWPORT_ZOOM &&
        Math.abs((m1.x - out.x) / out.zoom - (m0.x - start.x) / start.zoom) < 1e-6 &&
        Math.abs((m1.y - out.y) / out.zoom - (m0.y - start.y) / start.zoom) < 1e-6 &&
        Math.abs(still.zoom - start.zoom) < 1e-12 &&
        Math.abs(still.x - start.x) < 1e-6 &&
        Math.abs(still.y - start.y) < 1e-6
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-VIEW-05",
    claim: "clampViewport is idempotent and keeps min(80px, 35%) of the image on screen per axis",
    arb: fc.tuple(anyViewport, stageSize, stageSize),
    holds: ([viewport, content, stage]) => {
      const once = clampViewport({ viewport, content, stage });
      const twice = clampViewport({ viewport: once, content, stage });
      const visible = (stageEdge: number, contentEdge: number, pan: number) => {
        const scaled = contentEdge * once.zoom;
        const lead = stageEdge / 2 + pan - scaled / 2;
        const overlap = Math.min(stageEdge, lead + scaled) - Math.max(0, lead);
        return overlap >= Math.min(80, scaled * 0.35, stageEdge) - 1e-6;
      };
      return (
        JSON.stringify(once) === JSON.stringify(twice) &&
        !Object.is(once.x, -0) &&
        !Object.is(once.y, -0) &&
        visible(stage.width, content.width, once.x) &&
        visible(stage.height, content.height, once.y)
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-VIEW-06",
    claim: "stageMaxZoom never drops below MAX_VIEWPORT_ZOOM and grows with the base fit ratio",
    arb: fc.tuple(k, k, fc.double({ min: 1e-4, max: 100, noNaN: true })),
    holds: ([baseFitK, other, fitK]) => {
      const z = stageMaxZoom({ baseFitK, fitK });
      const [lo, hi] = baseFitK <= other ? [baseFitK, other] : [other, baseFitK];
      const finite = [lo, hi].every((v) => Number.isFinite(v) && v > 0);
      return (
        Number.isFinite(z) &&
        z >= MAX_VIEWPORT_ZOOM &&
        (!finite || stageMaxZoom({ baseFitK: lo, fitK }) <= stageMaxZoom({ baseFitK: hi, fitK }))
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-VIEW-07",
    claim: "dotGridSpacing stays in [16, 32) and differs from 24 * zoom by an exact power of two",
    arb: fc.double({ min: 1e-6, max: 1e6, noNaN: true }),
    holds: (zoom) => {
      const spacing = dotGridSpacing(zoom);
      const octaves = Math.log2((24 * zoom) / spacing);
      return spacing >= 16 && spacing < 32 && Math.abs(octaves - Math.round(octaves)) < 1e-9;
    },
    numRuns: 200,
  }),
  law({
    id: "INV-VIEW-08",
    claim: "wheelZoomFactor is positive, bounded, decreasing, and opposite deltas cancel",
    arb: fc.tuple(wheelDelta, wheelDelta),
    holds: ([d1, d2]) => {
      const [lo, hi] = d1 <= d2 ? [d1, d2] : [d2, d1];
      const f = wheelZoomFactor(d1);
      return (
        f >= Math.exp(-0.4) &&
        f <= Math.exp(0.4) &&
        wheelZoomFactor(lo) >= wheelZoomFactor(hi) &&
        Math.abs(f * wheelZoomFactor(-d1) - 1) < 1e-12
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-IMG-01",
    claim: "clamp is total and idempotent, lands in [min, max] and maps NaN to min",
    arb: fc.tuple(anyValue, bound, bound),
    holds: ([v, a, b]) => {
      const [min, max] = a <= b ? [a, b] : [b, a];
      const out = clamp(v, min, max);
      return (
        out >= min &&
        out <= max &&
        clamp(out, min, max) === out &&
        (!Number.isNaN(v) || out === min) &&
        (v < min || v > max || Number.isNaN(v) || out === v)
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-IMG-02",
    claim:
      "clampNormalizedRect is total, idempotent, keeps rects in the unit square at minimum size and ignores drag direction",
    arb: rawRect,
    holds: (rect) => {
      const out = clampNormalizedRect(rect);
      const flipped = clampNormalizedRect({
        x: rect.x + rect.width,
        y: rect.y + rect.height,
        width: -rect.width,
        height: -rect.height,
      });
      const finite = [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite);
      return (
        [out.x, out.y, out.width, out.height].every(Number.isFinite) &&
        inUnitSquare(out) &&
        out.width >= MIN_RECT_SIZE &&
        out.height >= MIN_RECT_SIZE &&
        sameRect(clampNormalizedRect(out), out, 0) &&
        (!finite || sameRect(flipped, out, 1e-12))
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-IMG-03",
    claim: "setImageCrop stores the clamped crop, is idempotent and changes nothing else",
    arb: fc.tuple(rawRect, redactionListArb),
    holds: ([rect, redactions]) => {
      const state = deepFreeze({ ...createInitialImageState(), redactions });
      const once = setImageCrop(state, rect);
      return (
        sameRect(once.crop, clampNormalizedRect(rect), 0) &&
        JSON.stringify(setImageCrop(once, once.crop)) === JSON.stringify(once) &&
        JSON.stringify({ ...once, crop: null }) === JSON.stringify({ ...state, crop: null }) &&
        sameRect(state.crop, FULL_RECT, 0)
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-IMG-04",
    claim: "createRedaction stores a clamped rect and an intensity in [0, 1]",
    arb: fc.tuple(
      rawRect,
      fc.option(fc.oneof(fc.double(), fc.constant(Number.NaN)), { nil: undefined }),
    ),
    holds: ([rect, intensity]) => {
      const box = createRedaction({
        id: "r",
        rect,
        style: "blur",
        ...(intensity === undefined ? {} : { intensity }),
      });
      return (
        sameRect(box.rect, clampNormalizedRect(rect), 0) && box.intensity >= 0 && box.intensity <= 1
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-IMG-05",
    claim: "addRedaction keeps ids unique, puts the new box last and keeps the others in order",
    arb: fc.tuple(redactionListArb, redactionArb),
    holds: ([list, box]) => {
      const out = addRedaction(deepFreeze(list), deepFreeze(box));
      const ids = out.map((r) => r.id);
      const others = list.filter((r) => r.id !== box.id);
      return (
        new Set(ids).size === ids.length &&
        out.at(-1) === box &&
        out.length === others.length + 1 &&
        others.every((r, i) => out[i] === r) &&
        JSON.stringify(addRedaction(out, box)) === JSON.stringify(out)
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-IMG-06",
    claim: "removeRedaction undoes addRedaction of a new id and removes only that id",
    arb: fc.tuple(redactionListArb, redactionArb, fc.constantFrom("a", "b", "c", "z")),
    holds: ([list, box, id]) => {
      const fresh = { ...box, id: "new" };
      const removed = removeRedaction(deepFreeze(list), id);
      return (
        JSON.stringify(removeRedaction(addRedaction(list, fresh), "new")) ===
          JSON.stringify(list) &&
        removed.every((r) => r.id !== id) &&
        removed.length === list.filter((r) => r.id !== id).length
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-IMG-07",
    claim:
      "updateRedaction keeps order and identity of untouched boxes, re-clamps the target and is idempotent",
    arb: fc.tuple(redactionListArb, fc.constantFrom("a", "b", "z"), redactionPatch),
    holds: ([list, id, p]) => {
      const once = updateRedaction(deepFreeze(list), id, p);
      const twice = updateRedaction(once, id, p);
      return (
        once.length === list.length &&
        once.every((r, i) => {
          const before = list[i];
          if (before === undefined || r.id !== before.id) return false;
          if (r.id !== id) return r === before;
          return inUnitSquare(r.rect) && r.intensity >= 0 && r.intensity <= 1;
        }) &&
        JSON.stringify(twice) === JSON.stringify(once)
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-IMG-08",
    claim: "adding then removing a redaction in the document keeps the selection consistent",
    arb: fc.tuple(redactionListArb, redactionArb, fc.constantFrom("a", "b", "z")),
    holds: ([list, box, removeId]) => {
      const state = deepFreeze({ ...createInitialImageState(), redactions: list });
      const added = addImageRedaction(state, box);
      const removed = removeImageRedaction(added, removeId);
      const ids = removed.redactions.map((r) => r.id);
      return (
        added.selectedRedactionId === box.id &&
        (removed.selectedRedactionId === null || ids.includes(removed.selectedRedactionId)) &&
        (removeId === box.id
          ? removed.selectedRedactionId === null
          : removed.selectedRedactionId === box.id)
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-IMG-09",
    claim:
      "updateImageFrame keeps padding in [0, 512] and radius in [0, 256], and two patches equal their merge",
    arb: fc.tuple(framePatch, framePatch),
    holds: ([p1, p2]) => {
      const state = deepFreeze(createInitialImageState());
      const seq = updateImageFrame(updateImageFrame(state, p1), p2);
      const merged = updateImageFrame(state, { ...p1, ...p2 });
      const { frame } = seq;
      return (
        frame.padding >= 0 &&
        frame.padding <= 512 &&
        frame.radius >= 0 &&
        frame.radius <= 256 &&
        JSON.stringify(seq) === JSON.stringify(merged)
      );
    },
    numRuns: 200,
  }),
  law({
    id: "INV-IMG-10",
    claim:
      "resetImageTransform is idempotent, undoes any sequence of turns and flips and keeps everything else",
    arb: fc.tuple(
      validRect,
      fc.array(fc.constantFrom("rotate" as const, "flip" as const), { maxLength: 8 }),
      redactionListArb,
      frameArb,
    ),
    holds: ([crop, steps, redactions, frame]) => {
      const start: ImageDocumentState = deepFreeze({
        ...createInitialImageState(),
        crop,
        redactions,
        frame,
      });
      const moved = steps.reduce<ImageDocumentState>(
        (s, step) => (step === "rotate" ? rotateGeometryCw(s) : flipGeometryX(s)),
        start,
      );
      const reset = resetImageTransform(moved);
      return (
        JSON.stringify(resetImageTransform(reset)) === JSON.stringify(reset) &&
        JSON.stringify(reset) === JSON.stringify(resetImageTransform(start)) &&
        reset.redactions === redactions &&
        reset.frame === frame &&
        isFull(reset.crop) &&
        reset.rotation === 0 &&
        !reset.flipX
      );
    },
    numRuns: 200,
  }),
  // Crop the left half (x 0..0.5) at rotation 0, then rotateImage: the crop keeps its numbers
  // but now sits in a turned frame, so it covers the source's bottom half
  // ({ x: 0, y: 0.5, width: 1, height: 0.5 }) instead of its left half. rotateGeometryCw (the
  // editor's own turn) keeps the left half; rotateImage is exported from core beside it.
  counterexample({
    id: "CEX-IMG-01",
    claim: "rotateImage keeps the crop on the same source pixels",
    arb: fc.tuple(geometryArb),
    holds: ([geometry], check) => {
      const state = { ...createInitialImageState(), ...geometry };
      check(sameRect(sourceCrop(rotateImage(state)), sourceCrop(state), 1e-9));
    },
    pin: [{ crop: { x: 0, y: 0, width: 0.5, height: 1 }, rotation: 0, flipX: false }] satisfies [
      ImageGeometry,
    ],
    numRuns: 200,
  }),
  // At rotation 90, flipImage toggles flipX only, which mirrors the source left-right, i.e. the
  // picture top-to-bottom on screen: a source rect seen at { x: 0.5, y: 0 } moves to
  // { x: 0.5, y: 0.5 } instead of { x: 0, y: 0 }. flipGeometryX (the editor's flip) inverts the
  // rotation too, as its doc says; flipImage is the exported document op that does not.
  counterexample({
    id: "CEX-IMG-02",
    claim: "flipImage mirrors the image left-to-right as the user sees it",
    arb: fc.tuple(rotationArb, fc.boolean(), validRect),
    holds: ([rotation, flipX, probe], check) => {
      const state = { ...createInitialImageState(), rotation, flipX };
      const seen = sourceRectToView(probe, state);
      const mirrored = { ...seen, x: 1 - seen.x - seen.width };
      check(sameRect(sourceRectToView(probe, flipImage(state)), mirrored, 1e-9));
    },
    pin: [90, false, { x: 0, y: 0, width: 0.5, height: 0.5 }] satisfies [
      ImageRotation,
      boolean,
      NormalizedRect,
    ],
    numRuns: 200,
  }),
];
