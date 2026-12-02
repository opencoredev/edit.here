import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  filmstripTimestamps,
  resizeCrop,
  VIDEO_CROP_ASPECTS,
  type CropHandle,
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
});
