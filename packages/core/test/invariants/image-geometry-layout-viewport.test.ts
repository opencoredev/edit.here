import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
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

const RUNS = { numRuns: 200 };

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
    for (const key of Object.keys(value)) {
      deepFreeze(Reflect.get(value, key));
    }
  }
  return value;
}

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

describe("image geometry", () => {
  it("INV-GEO-01: orientRect and unorientRect are inverses for all eight orientations", () => {
    expect(() =>
      fc.assert(
        fc.property(validRect, rotationArb, fc.boolean(), (rect, rotation, flipX) => {
          const orientation = { rotation, flipX };
          return (
            sameRect(unorientRect(orientRect(rect, orientation), orientation), rect, 1e-12) &&
            sameRect(orientRect(unorientRect(rect, orientation), orientation), rect, 1e-12)
          );
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-GEO-02: orientationMatrix maps source pixels where orientRect maps the normalized rect", () => {
    expect(() =>
      fc.assert(
        fc.property(
          validRect,
          rotationArb,
          fc.boolean(),
          sizeArb,
          (rect, rotation, flipX, size) => {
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
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-GEO-03: sourceRectToView and viewRectToSource round-trip for any crop and orientation", () => {
    expect(() =>
      fc.assert(
        fc.property(validRect, geometryArb, (rect, geometry) =>
          sameRect(viewRectToSource(sourceRectToView(rect, geometry), geometry), rect, 1e-9),
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-GEO-04: rotateGeometryCw and flipGeometryX keep the crop on the same source pixels", () => {
    expect(() =>
      fc.assert(
        fc.property(geometryArb, (geometry) => {
          const before = sourceCrop(geometry);
          return (
            sameRect(sourceCrop(rotateGeometryCw(geometry)), before, 1e-9) &&
            sameRect(sourceCrop(flipGeometryX(geometry)), before, 1e-9)
          );
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-GEO-05: rotateGeometryCw turns and flipGeometryX mirrors the view as the user sees it", () => {
    expect(() =>
      fc.assert(
        fc.property(validRect, geometryArb, (rect, geometry) => {
          const view = sourceRectToView(rect, geometry);
          const mirrored = { ...view, x: 1 - view.x - view.width };
          return (
            sameRect(
              sourceRectToView(rect, rotateGeometryCw(geometry)),
              rotateRectCw(view),
              1e-7,
            ) && sameRect(sourceRectToView(rect, flipGeometryX(geometry)), mirrored, 1e-7)
          );
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-GEO-06: turns and flips obey the dihedral laws (four turns, two flips, flip-turn-flip = three turns)", () => {
    expect(() =>
      fc.assert(
        fc.property(geometryArb, (geometry) => {
          const r1 = rotateGeometryCw(geometry);
          const r3 = rotateGeometryCw(rotateGeometryCw(r1));
          const r4 = rotateGeometryCw(r3);
          const ff = flipGeometryX(flipGeometryX(geometry));
          const frf = flipGeometryX(rotateGeometryCw(flipGeometryX(geometry)));
          return (
            sameOrientation(r4, geometry) &&
            sameOrientation(ff, geometry) &&
            sameOrientation(frf, r3)
          );
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-GEO-07: turning or flipping a valid crop keeps it in the unit square with at least the minimum size", () => {
    expect(() =>
      fc.assert(
        fc.property(geometryArb, (geometry) =>
          [rotateGeometryCw(geometry), flipGeometryX(geometry)].every(
            ({ crop }) =>
              inUnitSquare(crop, 1e-12) &&
              crop.width >= MIN_RECT_SIZE - 1e-15 &&
              crop.height >= MIN_RECT_SIZE - 1e-15,
          ),
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-GEO-08: intersectRects is commutative, contained in both inputs and null exactly when they don't overlap", () => {
    expect(() =>
      fc.assert(
        fc.property(validRect, validRect, (a, b) => {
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
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-GEO-09: rectFromPoints is symmetric in its points and stays inside its bounds", () => {
    const point = fc.record({ x: edgy, y: edgy });
    expect(() =>
      fc.assert(
        fc.property(point, point, validRect, (a, b, within) => {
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
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-GEO-10: dragRect keeps a valid rect valid and moves only the edges its handle names", () => {
    const delta = fc.double({ min: -1.5, max: 1.5, noNaN: true });
    expect(() =>
      fc.assert(
        fc.property(
          validRect,
          fc.constantFrom(...HANDLES),
          delta,
          delta,
          (rect, handle, dx, dy) => {
            const out = dragRect({ rect, handle, dx, dy });
            const eps = 1e-12;
            const before = edges(rect);
            const after = edges(out);
            const keptEdges =
              handle === "move"
                ? Math.abs(out.width - rect.width) <= eps &&
                  Math.abs(out.height - rect.height) <= eps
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
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-GEO-11: nudgeCrop moves a pixel-aligned crop by exactly the nudge in whole pixels, keeps its size and undoes exactly", () => {
    const side = fc.integer({ min: 2, max: 4000 });
    const step = fc.integer({ min: -50, max: 50 });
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
    expect(() =>
      fc.assert(
        fc.property(aligned, step, step, ({ w, h, px }, dx, dy) => {
          const oriented = { width: w, height: h };
          const crop = { x: px.x / w, y: px.y / h, width: px.width / w, height: px.height / h };
          const moved = nudgeCrop({ crop, oriented, dxPixels: dx, dyPixels: dy });
          const back = nudgeCrop({ crop: moved, oriented, dxPixels: -dx, dyPixels: -dy });
          const room =
            px.x + dx >= 0 &&
            px.x + px.width + dx <= w &&
            px.y + dy >= 0 &&
            px.y + px.height + dy <= h;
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
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  // A 7 px wide image with the crop's left edge on a half pixel (x = 1.5 / 7, so 1.5 px, which
  // imageCropPixels rounds to 2). One right-arrow nudge adds 1 / 7, and (1.5 / 7 + 1 / 7) * 7 is
  // 2.4999999999999996, which rounds back to 2: the exported crop does not move, and the next
  // press jumps 2 px. nudgeCrop never snaps the crop to the pixel grid it claims to move on.
  it.fails("CEX-GEO-03: a 1 px nudgeCrop moves the crop's pixel rect by exactly 1 px", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 64 }),
        fc.integer({ min: 0, max: 126 }),
        fc.integer({ min: 1, max: 63 }),
        fc.constantFrom(-1, 1),
        (size, halfPixels, widthPixels, dxPixels) => {
          const left = halfPixels / 2;
          const room = left + dxPixels >= 0 && left + Math.max(0, dxPixels) + widthPixels <= size;
          const oriented = { width: size, height: size };
          const crop = { x: left / size, y: 0, width: widthPixels / size, height: 1 };
          const before = imageCropPixels(crop, oriented);
          const after = imageCropPixels(
            nudgeCrop({ crop, oriented, dxPixels, dyPixels: 0 }),
            oriented,
          );
          expect(!room || after.x - before.x === dxPixels).toBe(true);
        },
      ),
      { numRuns: 300, examples: [[7, 3, 3, 1]] },
    );
  });

  it("INV-GEO-12: cropFromCenter always returns a valid crop and round-trips cropToCenter", () => {
    const value = fc.record({
      center: fc.record({ x: coord, y: coord }),
      size: fc.record({ width: coord, height: coord }),
    });
    expect(() =>
      fc.assert(
        fc.property(value, validRect, (v, crop) => {
          const fromAny = cropFromCenter(v);
          return (
            inUnitSquare(fromAny) &&
            fromAny.width >= MIN_RECT_SIZE &&
            fromAny.height >= MIN_RECT_SIZE &&
            sameRect(cropFromCenter(cropToCenter(crop)), crop, 2e-6)
          );
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  // Redaction box (source x 0.1..0.9) wider than a crop of x 0.3..0.7, so its view rect is
  // { x: -0.5, width: 2 }. A pure vertical move (dx 0, dy 0.1) pins its view x to 1 - 2 = -1 and
  // the stored source rect jumps from x 0.1 to x 0 (10% of the image), hidden until uncropped.
  it("INV-GEO-13: a vertical drag of a redaction never shifts it horizontally in the view", () => {
    const pinned: ImageGeometry = {
      crop: { x: 0.3, y: 0, width: 0.4, height: 1 },
      rotation: 0,
      flipX: false,
    };
    fc.assert(
      fc.property(
        geometryArb,
        validRect,
        fc.double({ min: -1, max: 1, noNaN: true }),
        (geometry, source, dy) => {
          const before = sourceRectToView(source, geometry);
          const view = dragRect({ rect: before, handle: "move", dx: 0, dy });
          const [moved] = updateRedaction(
            [createRedaction({ id: "r", rect: source, style: "blackout" })],
            "r",
            { rect: viewRectToSource(view, geometry) },
          );
          const after = sourceRectToView(moved?.rect ?? FULL_RECT, geometry);
          expect(after.x).toBeCloseTo(before.x, 9);
          expect(after.width).toBeCloseTo(before.width, 9);
        },
      ),
      { numRuns: 300, examples: [[pinned, { x: 0.1, y: 0.4, width: 0.8, height: 0.1 }, 0.1]] },
    );
  });

  // Crop 0.45..0.55 (10% of the image), redaction source x 0.46..0.51. Dragging its west handle
  // by dx 0.45 stops at the view-space minimum (0.01 of the view = 0.001 of the source), then
  // createRedaction re-applies MIN_RECT_SIZE in source space and grows it east: 0.51 -> 0.515.
  it.fails("CEX-GEO-02: dragging a redaction's west handle with dragRect's default minimum never moves its east edge", () => {
    fc.assert(
      fc.property(
        geometryArb,
        validRect,
        fc.double({ min: -1, max: 1, noNaN: true }),
        (geometry, source, dx) => {
          const [before, after] = eastEdgesAfterWestDrag({ geometry, source, dx, viewMin: false });
          expect(after).toBeCloseTo(before, 9);
        },
      ),
      { numRuns: 300, examples: [[tightCrop, tightBox, 0.45]] },
    );
  });

  it("INV-GEO-14: dragging a redaction's west handle with minViewRectSize (the editor's path) never moves its east edge", () => {
    fc.assert(
      fc.property(
        geometryArb,
        validRect,
        fc.double({ min: -1, max: 1, noNaN: true }),
        (geometry, source, dx) => {
          const [before, after] = eastEdgesAfterWestDrag({ geometry, source, dx, viewMin: true });
          expect(after).toBeCloseTo(before, 9);
        },
      ),
      { numRuns: 300, examples: [[tightCrop, tightBox, 0.45]] },
    );
  });
});

describe("image layout", () => {
  it("INV-LAYOUT-01: imageCropPixels is a whole-pixel rect of at least 1x1 inside the oriented image", () => {
    expect(() =>
      fc.assert(
        fc.property(validRect, sizeArb, (crop, size) => {
          const p = imageCropPixels(crop, size);
          return (
            [p.x, p.y, p.width, p.height].every(Number.isInteger) &&
            p.width >= 1 &&
            p.height >= 1 &&
            containsPixels({ x: 0, y: 0, ...size }, p)
          );
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYOUT-02: computeImageLayout nests image in content in output, caps the radius and gates shadow and hairline on padding", () => {
    expect(() =>
      fc.assert(
        fc.property(
          sizeArb,
          geometryArb,
          frameArb,
          fc.double({ min: 0.01, max: 1, noNaN: true }),
          (source, geometry, frame, scale) => {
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
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYOUT-03: at scale 1 without a frame the output is exactly croppedPixelSize", () => {
    expect(() =>
      fc.assert(
        fc.property(sizeArb, geometryArb, (source, geometry) => {
          const { output } = computeImageLayout({ source, geometry, frame: DEFAULT_FRAME_CONFIG });
          const cropped = croppedPixelSize(source, geometry);
          return output.width === cropped.width && output.height === cropped.height;
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYOUT-04: shrinking the scale never grows the output or the image", () => {
    const scale = fc.double({ min: 0.001, max: 1, noNaN: true });
    expect(() =>
      fc.assert(
        fc.property(
          sizeArb,
          geometryArb,
          frameArb,
          scale,
          scale,
          (source, geometry, frame, s1, s2) => {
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
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  const reach = fc.double({ min: 1, max: 4, noNaN: true });
  const expandedBounds = fc
    .record({ left: reach, top: reach, right: reach, bottom: reach })
    .map(({ left, top, right, bottom }) => ({
      x: -left,
      y: -top,
      width: 1 + left + right,
      height: 1 + top + bottom,
    }));

  it("INV-LAYOUT-05: an expanded composition contains the base image, drops the outer radius and keeps one shadow shape per piece", () => {
    const piece = fc.record({
      rect: fc.record({
        x: coord,
        y: coord,
        width: fc.double({ min: 0, max: 3, noNaN: true }),
        height: fc.double({ min: 0, max: 3, noNaN: true }),
      }),
      radius: fc.option(fc.integer({ min: 0, max: 400 })),
    });
    expect(() =>
      fc.assert(
        fc.property(
          sizeArb,
          geometryArb,
          frameArb,
          expandedBounds,
          fc.array(piece, { maxLength: 4 }),
          (source, geometry, frame, bounds, pieces) => {
            const layout = computeImageLayout({ source, geometry, frame, bounds, pieces });
            const shapesOk =
              layout.shadow === null
                ? layout.shadowShapes.length === 0
                : layout.shadowShapes.length === pieces.length &&
                  layout.shadowShapes.every(
                    (s) =>
                      s.radius >= 0 &&
                      s.radius * 2 <= Math.max(0, Math.min(s.rect.width, s.rect.height)),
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
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYOUT-06: imageLayoutsEqual is reflexive on recomputation and symmetric, and equal layouts have no base shift", () => {
    const small = fc.record({
      source: fc.record({
        width: fc.integer({ min: 1, max: 4 }),
        height: fc.integer({ min: 1, max: 4 }),
      }),
      rotation: fc.constantFrom<ImageRotation>(0, 90),
      padding: fc.constantFrom(0, 8),
    });
    expect(() =>
      fc.assert(
        fc.property(small, small, (va, vb) => {
          const a = layoutOf(va);
          const b = layoutOf(vb);
          const equal = imageLayoutsEqual(a, b);
          const shift = baseImageShift(a, b);
          return (
            imageLayoutsEqual(a, layoutOf(va)) &&
            equal === imageLayoutsEqual(b, a) &&
            (!equal || (shift !== null && shift.x === 0 && shift.y === 0))
          );
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYOUT-07: baseImageShift is antisymmetric and composes along a chain of composition changes", () => {
    expect(() =>
      fc.assert(
        fc.property(
          sizeArb,
          geometryArb,
          frameArb,
          expandedBounds,
          expandedBounds,
          expandedBounds,
          (source, geometry, frame, b1, b2, b3) => {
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
              s12.x === -s21.x &&
              s12.y === -s21.y &&
              s12.x + s23.x === s13.x &&
              s12.y + s23.y === s13.y
            );
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYOUT-08: scaleToFitEdge returns a scale in (0, 1] whose rounded size fits the edge", () => {
    expect(() =>
      fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 40000 }),
          fc.integer({ min: 1, max: 40000 }),
          fc.integer({ min: 1, max: 8000 }),
          (width, height, edge) => {
            const s = scaleToFitEdge({ width, height }, edge);
            return (
              s > 0 &&
              s <= 1 &&
              Math.max(Math.round(width * s), Math.round(height * s)) <= edge &&
              (s === 1) === Math.max(width, height) <= edge
            );
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYOUT-09: coverPixels stays inside the image and covers every pixel the rect touches", () => {
    expect(() =>
      fc.assert(
        fc.property(validRect, sizeArb, (rect, size) => {
          const p = coverPixels(rect, size);
          return (
            containsPixels({ x: 0, y: 0, ...size }, p) &&
            p.x <= rect.x * size.width &&
            p.y <= rect.y * size.height &&
            p.x + p.width >= Math.min(size.width, (rect.x + rect.width) * size.width) &&
            p.y + p.height >= Math.min(size.height, (rect.y + rect.height) * size.height)
          );
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYOUT-10: viewRectToCanvasPixels stays on the canvas and a larger margin never covers less", () => {
    const base = fc.record({
      x: fc.integer({ min: -200, max: 200 }),
      y: fc.integer({ min: -200, max: 200 }),
      width: fc.integer({ min: 1, max: 2000 }),
      height: fc.integer({ min: 1, max: 2000 }),
    });
    const view = fc.record({
      x: coord,
      y: coord,
      width: fc.double({ min: 0, max: 3, noNaN: true }),
      height: fc.double({ min: 0, max: 3, noNaN: true }),
    });
    const margin = fc.integer({ min: 0, max: 50 });
    expect(() =>
      fc.assert(
        fc.property(view, base, sizeArb, margin, margin, (v, b, size, m1, m2) => {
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
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYOUT-11: unionPixelRects is commutative and associative, has null as identity and contains both", () => {
    const rect = fc.option(
      fc.record({
        x: fc.integer({ min: -100, max: 100 }),
        y: fc.integer({ min: -100, max: 100 }),
        width: fc.integer({ min: 0, max: 200 }),
        height: fc.integer({ min: 0, max: 200 }),
      }),
    );
    expect(() =>
      fc.assert(
        fc.property(rect, rect, rect, (a, b, c) => {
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
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYOUT-12: redactionCellSize is at least 2 and never shrinks as intensity or the long edge grows", () => {
    const intensity = fc.oneof(
      fc.double({ min: -1, max: 2, noNaN: true }),
      fc.constant(Number.NaN),
    );
    const edge = fc.integer({ min: 0, max: 20000 });
    expect(() =>
      fc.assert(
        fc.property(intensity, intensity, edge, edge, (i1, i2, e1, e2) => {
          const t1 = Number.isNaN(i1) ? 0 : i1;
          const t2 = Number.isNaN(i2) ? 0 : i2;
          const [iLo, iHi] = t1 <= t2 ? [i1, i2] : [i2, i1];
          const [eLo, eHi] = e1 <= e2 ? [e1, e2] : [e2, e1];
          const lo = redactionCellSize({ intensity: iLo, imageLongEdge: eLo });
          const hi = redactionCellSize({ intensity: iHi, imageLongEdge: eHi });
          return Number.isInteger(lo) && lo >= 2 && lo <= hi;
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYOUT-13: suggestedFrameSize stays in range, grows with the image and survives updateImageFrame unchanged", () => {
    expect(() =>
      fc.assert(
        fc.property(sizeArb, sizeArb, (a, b) => {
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
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYOUT-14: exportFileName swaps the last extension for -edited.<format extension> and never leaves the base empty", () => {
    expect(() =>
      fc.assert(
        fc.property(fc.string({ maxLength: 12 }), fc.constantFrom(...FORMATS), (name, format) => {
          const out = exportFileName(name, format);
          const suffix = `-edited.${exportFormatInfo(format).extension}`;
          const dot = name.lastIndexOf(".");
          const base = dot >= 0 ? name.slice(0, dot) : name;
          return out === `${base === "" ? "image" : base}${suffix}`;
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-LAYOUT-15: resolveExportBackground never leaves an alpha-less format transparent and paints a visible frame unless transparency was asked for", () => {
    for (const preset of PRESETS) {
      for (const enabled of [false, true]) {
        for (const transparent of [false, true]) {
          for (const format of FORMATS) {
            const frame = { ...DEFAULT_FRAME_CONFIG, preset, enabled };
            const result = resolveExportBackground({ frame, transparent, format });
            const visibleFrame = enabled && preset !== "none";
            const alpha = exportFormatInfo(format).alpha;
            expect({ preset, enabled, transparent, format, kind: result.kind }).toEqual({
              preset,
              enabled,
              transparent,
              format,
              kind:
                visibleFrame && (!transparent || !alpha)
                  ? "frame"
                  : alpha
                    ? "transparent"
                    : "matte",
            });
          }
        }
      }
    }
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
    fc.assert(
      fc.property(
        frameArb,
        lookArb,
        fc.boolean(),
        fc.constantFrom(...FORMATS),
        (base, look, transparent, format) => {
          const frame: FrameConfig = { ...base, ...look };
          const result = resolveExportBackground({ frame, transparent, format });
          const alpha = exportFormatInfo(format).alpha;
          const visibleFrame = frame.enabled && frame.preset !== "none";
          expect(result).toEqual(
            visibleFrame && (!transparent || !alpha)
              ? { kind: "frame", background: frameBackground(frame) }
              : { kind: alpha ? "transparent" : "matte" },
          );
          expect(alpha || result.kind !== "transparent").toBe(true);
        },
      ),
      RUNS,
    );
  });

  // 4098x4095 is just over SAFE_CANVAS_PIXELS (16,781,310 px). scaleToFitArea gives 0.99988, and
  // computeImageLayout rounds 4097.5 and 4094.5 back up to 4098x4095, so the export's iOS retry
  // (exportImageBlob in apps/web render.ts) asks for the same oversized canvas and fails again.
  it.fails("CEX-LAYOUT-01: the layout at scaleToFitArea's scale fits under the canvas area limit", () => {
    fc.assert(
      fc.property(bigSourceArb, rotationArb, frameArb, (source, rotation, frame) => {
        const geometry: ImageGeometry = { crop: FULL_RECT, rotation, flipX: false };
        const full = computeImageLayout({ source, geometry, frame });
        const scale = scaleToFitArea(full.output, SAFE_CANVAS_PIXELS);
        const { output } = computeImageLayout({ source, geometry, frame, scale });
        expect(output.width * output.height).toBeLessThanOrEqual(SAFE_CANVAS_PIXELS);
      }),
      { numRuns: 300, examples: [[{ width: 4098, height: 4095 }, 0, DEFAULT_FRAME_CONFIG]] },
    );
  });

  it("INV-LAYOUT-16: for a full, unflipped crop with no picture layers, the layout at scaleLayoutToFitArea's scale (the export's fallback) fits under the canvas area limit, within 3 px of the exact scale", () => {
    fc.assert(
      fc.property(bigSourceArb, rotationArb, frameArb, (source, rotation, frame) => {
        const geometry: ImageGeometry = { crop: FULL_RECT, rotation, flipX: false };
        const layoutAt = (scale: number) => computeImageLayout({ source, geometry, frame, scale });
        const full = layoutAt(1).output;
        const exact = scaleToFitArea(full, SAFE_CANVAS_PIXELS);
        const scale = scaleLayoutToFitArea({ layoutAt, maxPixels: SAFE_CANVAS_PIXELS });
        const { output } = layoutAt(scale);
        expect(output.width * output.height).toBeLessThanOrEqual(SAFE_CANVAS_PIXELS);
        expect(scale).toBeGreaterThanOrEqual(exact - 3 / Math.max(full.width, full.height));
      }),
      {
        numRuns: 300,
        examples: [
          [{ width: 4098, height: 4095 }, 0, DEFAULT_FRAME_CONFIG],
          [
            { width: 3900, height: 4138 },
            0,
            { ...DEFAULT_FRAME_CONFIG, enabled: true, padding: 40 },
          ],
        ],
      },
    );
  });
});

describe("image viewport", () => {
  const offset = fc.double({ min: -5000, max: 5000, noNaN: true });
  const zoomIn = fc.double({ min: MIN_VIEWPORT_ZOOM, max: MAX_VIEWPORT_ZOOM, noNaN: true });
  const viewportArb: fc.Arbitrary<Viewport> = fc.record({ zoom: zoomIn, x: offset, y: offset });
  const point = fc.record({ x: offset, y: offset });
  const stagePixels = fc.integer({ min: 1, max: 6000 });
  const stageSize = fc.record({ width: stagePixels, height: stagePixels });

  it("INV-VIEW-01: clampViewportZoom is total, inside [min, max], idempotent and monotone", () => {
    const zoom = fc.oneof(
      fc.double({ min: -10, max: 100 }),
      fc.constantFrom(0, Number.NaN, Number.POSITIVE_INFINITY),
    );
    const maxZoom = fc.double({ min: 0, max: 100, noNaN: true });
    expect(() =>
      fc.assert(
        fc.property(zoom, zoom, maxZoom, (z1, z2, max) => {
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
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-VIEW-02: zoomViewportAt keeps the image point under the anchor fixed", () => {
    expect(() =>
      fc.assert(
        fc.property(
          viewportArb,
          fc.double({ min: 0.01, max: 100, noNaN: true }),
          point,
          (viewport, zoom, anchor) => {
            const out = zoomViewportAt({ viewport, zoom, anchor });
            return (
              out.zoom >= MIN_VIEWPORT_ZOOM &&
              out.zoom <= MAX_VIEWPORT_ZOOM &&
              Math.abs((anchor.x - out.x) / out.zoom - (anchor.x - viewport.x) / viewport.zoom) <
                1e-6 &&
              Math.abs((anchor.y - out.y) / out.zoom - (anchor.y - viewport.y) / viewport.zoom) <
                1e-6
            );
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-VIEW-03: zooming back to the old zoom at the same anchor restores the viewport", () => {
    expect(() =>
      fc.assert(
        fc.property(viewportArb, zoomIn, point, (viewport, zoom, anchor) => {
          const there = zoomViewportAt({ viewport, zoom, anchor });
          const back = zoomViewportAt({ viewport: there, zoom: viewport.zoom, anchor });
          return (
            back.zoom === viewport.zoom &&
            Math.abs(back.x - viewport.x) < 1e-6 &&
            Math.abs(back.y - viewport.y) < 1e-6
          );
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-VIEW-04: pinchViewport keeps the start midpoint's image point under the current midpoint and is the identity for unmoved fingers", () => {
    const finger = fc.record({
      x: fc.integer({ min: -3000, max: 3000 }),
      y: fc.integer({ min: -3000, max: 3000 }),
    });
    expect(() =>
      fc.assert(
        fc.property(viewportArb, finger, finger, finger, finger, (start, a, b, c, d) => {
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
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-VIEW-05: clampViewport is idempotent and keeps min(80px, 35%) of the image on screen per axis", () => {
    const anyViewport = fc.record({
      zoom: fc.double({ min: 0.01, max: 100, noNaN: true }),
      x: offset,
      y: offset,
    });
    expect(() =>
      fc.assert(
        fc.property(anyViewport, stageSize, stageSize, (viewport, content, stage) => {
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
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-VIEW-06: stageMaxZoom never drops below MAX_VIEWPORT_ZOOM and grows with the base fit ratio", () => {
    const k = fc.oneof(
      fc.double({ min: 1e-4, max: 100, noNaN: true }),
      fc.constantFrom(0, -1, Number.NaN, Number.POSITIVE_INFINITY),
    );
    expect(() =>
      fc.assert(
        fc.property(
          k,
          k,
          fc.double({ min: 1e-4, max: 100, noNaN: true }),
          (baseFitK, other, fitK) => {
            const z = stageMaxZoom({ baseFitK, fitK });
            const [lo, hi] = baseFitK <= other ? [baseFitK, other] : [other, baseFitK];
            const finite = [lo, hi].every((v) => Number.isFinite(v) && v > 0);
            return (
              Number.isFinite(z) &&
              z >= MAX_VIEWPORT_ZOOM &&
              (!finite ||
                stageMaxZoom({ baseFitK: lo, fitK }) <= stageMaxZoom({ baseFitK: hi, fitK }))
            );
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-VIEW-07: dotGridSpacing stays in [16, 32) and differs from 24 * zoom by an exact power of two", () => {
    expect(() =>
      fc.assert(
        fc.property(fc.double({ min: 1e-6, max: 1e6, noNaN: true }), (zoom) => {
          const spacing = dotGridSpacing(zoom);
          const octaves = Math.log2((24 * zoom) / spacing);
          return spacing >= 16 && spacing < 32 && Math.abs(octaves - Math.round(octaves)) < 1e-9;
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-VIEW-08: wheelZoomFactor is positive, bounded, decreasing, and opposite deltas cancel", () => {
    const delta = fc.double({ min: -1e4, max: 1e4, noNaN: true });
    expect(() =>
      fc.assert(
        fc.property(delta, delta, (d1, d2) => {
          const [lo, hi] = d1 <= d2 ? [d1, d2] : [d2, d1];
          const f = wheelZoomFactor(d1);
          return (
            f >= Math.exp(-0.4) &&
            f <= Math.exp(0.4) &&
            wheelZoomFactor(lo) >= wheelZoomFactor(hi) &&
            Math.abs(f * wheelZoomFactor(-d1) - 1) < 1e-12
          );
        }),
        RUNS,
      ),
    ).not.toThrow();
  });
});

describe("image document operations", () => {
  it("INV-IMG-01: clamp is total and idempotent, lands in [min, max] and maps NaN to min", () => {
    const value = fc.oneof(
      fc.double(),
      fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
    );
    const bound = fc.double({ min: -1e6, max: 1e6, noNaN: true });
    expect(() =>
      fc.assert(
        fc.property(value, bound, bound, (v, a, b) => {
          const [min, max] = a <= b ? [a, b] : [b, a];
          const out = clamp(v, min, max);
          return (
            out >= min &&
            out <= max &&
            clamp(out, min, max) === out &&
            (!Number.isNaN(v) || out === min) &&
            (v < min || v > max || Number.isNaN(v) || out === v)
          );
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-IMG-02: clampNormalizedRect is total, idempotent, keeps rects in the unit square at minimum size and ignores drag direction", () => {
    expect(() =>
      fc.assert(
        fc.property(rawRect, (rect) => {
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
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-IMG-03: setImageCrop stores the clamped crop, is idempotent and changes nothing else", () => {
    expect(() =>
      fc.assert(
        fc.property(rawRect, redactionListArb, (rect, redactions) => {
          const state = deepFreeze({ ...createInitialImageState(), redactions });
          const once = setImageCrop(state, rect);
          return (
            sameRect(once.crop, clampNormalizedRect(rect), 0) &&
            JSON.stringify(setImageCrop(once, once.crop)) === JSON.stringify(once) &&
            JSON.stringify({ ...once, crop: null }) === JSON.stringify({ ...state, crop: null }) &&
            sameRect(state.crop, FULL_RECT, 0)
          );
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-IMG-04: createRedaction stores a clamped rect and an intensity in [0, 1]", () => {
    expect(() =>
      fc.assert(
        fc.property(
          rawRect,
          fc.option(fc.oneof(fc.double(), fc.constant(Number.NaN)), { nil: undefined }),
          (rect, intensity) => {
            const box = createRedaction({
              id: "r",
              rect,
              style: "blur",
              ...(intensity === undefined ? {} : { intensity }),
            });
            return (
              sameRect(box.rect, clampNormalizedRect(rect), 0) &&
              box.intensity >= 0 &&
              box.intensity <= 1
            );
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-IMG-05: addRedaction keeps ids unique, puts the new box last and keeps the others in order", () => {
    expect(() =>
      fc.assert(
        fc.property(redactionListArb, redactionArb, (list, box) => {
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
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-IMG-06: removeRedaction undoes addRedaction of a new id and removes only that id", () => {
    expect(() =>
      fc.assert(
        fc.property(
          redactionListArb,
          redactionArb,
          fc.constantFrom("a", "b", "c", "z"),
          (list, box, id) => {
            const fresh = { ...box, id: "new" };
            const removed = removeRedaction(deepFreeze(list), id);
            return (
              JSON.stringify(removeRedaction(addRedaction(list, fresh), "new")) ===
                JSON.stringify(list) &&
              removed.every((r) => r.id !== id) &&
              removed.length === list.filter((r) => r.id !== id).length
            );
          },
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-IMG-07: updateRedaction keeps order and identity of untouched boxes, re-clamps the target and is idempotent", () => {
    const patch = fc.record(
      {
        rect: rawRect,
        style: fc.constantFrom("blackout" as const, "blur" as const),
        intensity: fc.double({ min: -1, max: 2 }),
      },
      { requiredKeys: [] },
    );
    expect(() =>
      fc.assert(
        fc.property(redactionListArb, fc.constantFrom("a", "b", "z"), patch, (list, id, p) => {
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
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-IMG-08: adding then removing a redaction in the document keeps the selection consistent", () => {
    expect(() =>
      fc.assert(
        fc.property(
          redactionListArb,
          redactionArb,
          fc.constantFrom("a", "b", "z"),
          (list, box, removeId) => {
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
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-IMG-09: updateImageFrame keeps padding in [0, 512] and radius in [0, 256], and two patches equal their merge", () => {
    const n = fc.oneof(
      fc.double({ min: -1000, max: 1000 }),
      fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY),
    );
    const patch = fc.record(
      {
        padding: n,
        radius: n,
        enabled: fc.boolean(),
        shadow: fc.boolean(),
        preset: fc.constantFrom(...PRESETS),
      },
      { requiredKeys: [] },
    );
    expect(() =>
      fc.assert(
        fc.property(patch, patch, (p1, p2) => {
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
        }),
        RUNS,
      ),
    ).not.toThrow();
  });

  it("INV-IMG-10: resetImageTransform is idempotent, undoes any sequence of turns and flips and keeps everything else", () => {
    expect(() =>
      fc.assert(
        fc.property(
          validRect,
          fc.array(fc.constantFrom("rotate" as const, "flip" as const), { maxLength: 8 }),
          redactionListArb,
          frameArb,
          (crop, steps, redactions, frame) => {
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
        ),
        RUNS,
      ),
    ).not.toThrow();
  });

  // Crop the left half (x 0..0.5) at rotation 0, then rotateImage: the crop keeps its numbers
  // but now sits in a turned frame, so it covers the source's bottom half
  // ({ x: 0, y: 0.5, width: 1, height: 0.5 }) instead of its left half. rotateGeometryCw (the
  // editor's own turn) keeps the left half; rotateImage is exported from core beside it.
  it.fails("CEX-IMG-01: rotateImage keeps the crop on the same source pixels", () => {
    fc.assert(
      fc.property(geometryArb, (geometry) => {
        const state = { ...createInitialImageState(), ...geometry };
        expect(sameRect(sourceCrop(rotateImage(state)), sourceCrop(state), 1e-9)).toBe(true);
      }),
      {
        numRuns: 200,
        examples: [[{ crop: { x: 0, y: 0, width: 0.5, height: 1 }, rotation: 0, flipX: false }]],
      },
    );
  });

  // At rotation 90, flipImage toggles flipX only, which mirrors the source left-right, i.e. the
  // picture top-to-bottom on screen: a source rect seen at { x: 0.5, y: 0 } moves to
  // { x: 0.5, y: 0.5 } instead of { x: 0, y: 0 }. flipGeometryX (the editor's flip) inverts the
  // rotation too, as its doc says; flipImage is the exported document op that does not.
  it.fails("CEX-IMG-02: flipImage mirrors the image left-to-right as the user sees it", () => {
    fc.assert(
      fc.property(rotationArb, fc.boolean(), validRect, (rotation, flipX, probe) => {
        const state = { ...createInitialImageState(), rotation, flipX };
        const seen = sourceRectToView(probe, state);
        const mirrored = { ...seen, x: 1 - seen.x - seen.width };
        expect(sameRect(sourceRectToView(probe, flipImage(state)), mirrored, 1e-9)).toBe(true);
      }),
      { numRuns: 200, examples: [[90, false, { x: 0, y: 0, width: 0.5, height: 0.5 }]] },
    );
  });
});

function isFull(rect: NormalizedRect): boolean {
  return rect.x === 0 && rect.y === 0 && rect.width === 1 && rect.height === 1;
}
