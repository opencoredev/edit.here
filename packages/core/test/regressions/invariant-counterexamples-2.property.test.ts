import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { filmstripTimestamps } from "../../src/index";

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
});
