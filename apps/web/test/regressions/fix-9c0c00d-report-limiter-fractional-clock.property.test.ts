import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createReportLimiter } from "../../../../middleware";

describe("report limiter on a fractional clock (fix 9c0c00d)", () => {
  it("refills a token within a millisecond or two of a second passing, whatever the clock's fractions", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1e9, noNaN: true }),
        fc.array(fc.double({ min: 0.001, max: 40, noNaN: true }), { minLength: 1, maxLength: 30 }),
        (start, steps) => {
          let time = start;
          const allow = createReportLimiter(1, 1, () => time);
          expect(allow()).toBe(true);
          let refilled = false;
          for (let i = 0; !refilled && time - start < 1002; i++) {
            time += steps[i % steps.length]!;
            refilled = allow();
          }
          expect(refilled).toBe(true);
        },
      ),
      { numRuns: 200 },
    );
  });
});
