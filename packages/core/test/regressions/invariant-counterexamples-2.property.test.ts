import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  applyAnnotationStyle,
  commitImageState,
  createHistory,
  createInitialImageState,
  filmstripTimestamps,
  imageCropPixels,
  MIN_RECT_SIZE,
  moveAnnotation,
  nudgeCrop,
  replaceImageAnnotation,
  resizeCrop,
  sameAnnotationControls,
  sourceRectToView,
  VIDEO_CROP_ASPECTS,
  type AnnotationStyle,
  type CropHandle,
  type ImageDocumentState,
  type ImageLayer,
  type ImageRotation,
  type NormalizedRect,
} from "../../src/index";

const HANDLES: readonly CropHandle[] = ["move", "n", "s", "e", "w", "ne", "nw", "se", "sw"];

/** A crop of whole thousandths, at least 0.01 on each side, inside the unit square. */
const cropArb: fc.Arbitrary<NormalizedRect> = fc
  .record({
    x: fc.integer({ min: 0, max: 990 }),
    y: fc.integer({ min: 0, max: 990 }),
    width: fc.integer({ min: 10, max: 1000 }),
    height: fc.integer({ min: 10, max: 1000 }),
  })
  .map(({ x, y, width, height }) => ({
    x: x / 1000,
    y: y / 1000,
    width: Math.min(width, 1000 - x) / 1000,
    height: Math.min(height, 1000 - y) / 1000,
  }));

describe("invariant counterexamples, second climb", () => {
  it("CEX-PLAY-01: every filmstrip timestamp lies inside [0, duration)", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 1e-6, max: 3600, noNaN: true }),
        fc.integer({ min: 1, max: 64 }),
        (duration, count) => {
          for (const time of filmstripTimestamps({ duration, count })) {
            expect(time).toBeGreaterThanOrEqual(0);
            expect(time).toBeLessThan(duration);
          }
        },
      ),
      { examples: [[0.0005, 1]] },
    );
  });

  it("CEX-VCROP-01: resizeCrop keeps every crop inside the frame, whatever its size", () => {
    fc.assert(
      fc.property(
        cropArb,
        fc.constantFrom(...HANDLES),
        fc.double({ min: -1, max: 1, noNaN: true }),
        fc.double({ min: -1, max: 1, noNaN: true }),
        fc.constantFrom(...VIDEO_CROP_ASPECTS),
        fc.record({
          width: fc.integer({ min: 2, max: 4096 }),
          height: fc.integer({ min: 2, max: 4096 }),
        }),
        (rect, handle, dx, dy, aspect, frame) => {
          const r = resizeCrop({ rect, handle, dx, dy, aspect, frame });
          expect(r.x).toBeGreaterThanOrEqual(-1e-9);
          expect(r.y).toBeGreaterThanOrEqual(-1e-9);
          expect(r.x + r.width).toBeLessThanOrEqual(1 + 1e-9);
          expect(r.y + r.height).toBeLessThanOrEqual(1 + 1e-9);
        },
      ),
      {
        examples: [
          [
            { x: 0, y: 0, width: 0.01, height: 0.01 },
            "sw",
            0,
            0,
            "free",
            { width: 1920, height: 1080 },
          ],
        ],
      },
    );
  });

  it("CEX-GEO-03: a 1 px nudgeCrop shifts the pixel rect by exactly 1 px, or leaves a blocked crop alone", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 4000 }),
        fc.integer({ min: 0, max: 7998 }),
        fc.integer({ min: 2, max: 8000 }),
        fc.constantFrom(-1, 1),
        fc.boolean(),
        (size, halfPixels, widthHalfPixels, step, vertical) => {
          const start = halfPixels / 2;
          const extent = widthHalfPixels / 2;
          fc.pre(start + extent <= size && extent / size >= MIN_RECT_SIZE);
          const oriented = { width: size, height: size };
          const crop = vertical
            ? { x: 0, y: start / size, width: 1, height: extent / size }
            : { x: start / size, y: 0, width: extent / size, height: 1 };
          const before = imageCropPixels(crop, oriented);
          const from = vertical ? before.y : before.x;
          const span = vertical ? before.height : before.width;
          fc.pre(span / size >= MIN_RECT_SIZE);
          const nudged = nudgeCrop({
            crop,
            oriented,
            dxPixels: vertical ? 0 : step,
            dyPixels: vertical ? step : 0,
          });
          const blocked = from + step < 0 || from + step + span > size;
          const shifted = vertical
            ? { ...before, y: before.y + step }
            : { ...before, x: before.x + step };
          expect(nudged === crop).toBe(blocked);
          expect(imageCropPixels(nudged, oriented)).toEqual(blocked ? before : shifted);
        },
      ),
      {
        examples: [
          [7, 3, 6, 1, false],
          [100, 99, 101, -1, false],
          [100, 99, 101, 1, false],
        ],
      },
    );
  });

  it("CEX-ANN-02: a restyle makes an undo step exactly when it changes the selected drawing", () => {
    const color = fc.constantFrom("#ff3b30", "#000000", "#ffffff");
    const size = fc.constantFrom(0.002, 0.005, 0.01);
    const patchArb: fc.Arbitrary<Partial<AnnotationStyle>> = fc.record(
      { color, size },
      { requiredKeys: [] },
    );
    fc.assert(
      fc.property(color, size, patchArb, fc.boolean(), (penColor, penSize, patch, selected) => {
        const state: ImageDocumentState = {
          ...createInitialImageState(),
          tool: "select",
          annotations: [
            { id: "a0", kind: "pen", color: penColor, size: penSize, points: [{ x: 0, y: 0 }] },
          ],
          selectedAnnotationId: selected ? "a0" : null,
        };
        const changes =
          selected &&
          ((patch.color !== undefined && patch.color !== penColor) ||
            (patch.size !== undefined && patch.size !== penSize));
        const next = commitImageState(createHistory(state), applyAnnotationStyle(state, patch));
        expect(next.past).toHaveLength(changes ? 1 : 0);
        expect(next.present.annotations[0]).toMatchObject(
          selected
            ? { color: penColor, size: penSize, ...patch }
            : { color: penColor, size: penSize },
        );
      }),
      { examples: [["#ff3b30", 0.005, {}, true]] },
    );
  });

  it("CEX-REPAINT-01: moving the selected picture keeps its exact size and its tool controls", () => {
    const rotations: readonly ImageRotation[] = [0, 90, 180, 270];
    const pictureArb: fc.Arbitrary<ImageLayer> = cropArb.map((rect) => ({
      id: "a0",
      kind: "image",
      assetId: "asset",
      rect,
      naturalWidth: 1,
      naturalHeight: 1,
      radius: 0,
    }));
    fc.assert(
      fc.property(
        cropArb,
        fc.constantFrom(...rotations),
        fc.boolean(),
        pictureArb,
        fc.double({ min: -1, max: 1, noNaN: true }),
        fc.double({ min: -1, max: 1, noNaN: true }),
        (crop, rotation, flipX, picture, dx, dy) => {
          const state: ImageDocumentState = {
            ...createInitialImageState(),
            crop,
            rotation,
            flipX,
            annotations: [picture],
            selectedAnnotationId: "a0",
          };
          const moved = moveAnnotation({ annotation: picture, dx, dy, geometry: state });
          expect(moved.rect.width).toBe(picture.rect.width);
          expect(moved.rect.height).toBe(picture.rect.height);
          expect(sameAnnotationControls(state, replaceImageAnnotation(state, moved))).toBe(true);
          const before = sourceRectToView(picture.rect, state);
          const after = sourceRectToView(moved.rect, state);
          expect(after.x).toBeCloseTo(before.x + dx, 6);
          expect(after.y).toBeCloseTo(before.y + dy, 6);
        },
      ),
      {
        examples: [
          [
            { x: 0, y: 0, width: 0.01, height: 0.01 },
            0,
            false,
            {
              id: "a0",
              kind: "image",
              assetId: "asset",
              rect: { x: 0, y: 0, width: 0.02, height: 0.3469202819720177 },
              naturalWidth: 1,
              naturalHeight: 1,
              radius: 0,
            },
            0,
            0,
          ],
        ],
      },
    );
  });
});
