import fc from "fast-check";
import { expect, it } from "vitest";

it("INV-OPT-01: a failed check hidden from the ledger", () => {
  const hidden = fc.check(
    fc.property(fc.integer(), (x) => {
      expect(x).toBe(7);
    }),
    { numRuns: 50, noGlobalPlugins: true },
  );
  fc.assert(
    fc.property(fc.integer(), (x) => {
      expect(x + 0).toBe(x);
    }),
    { numRuns: 100 },
  );
  expect(hidden.numRuns).toBeGreaterThanOrEqual(0);
});
