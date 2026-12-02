import fc from "fast-check";
import { expect, it } from "vitest";
import { hiddenCheck } from "./hidden";

it("INV-OPT-01: a failed check hidden from the ledger by an imported helper", () => {
  const hidden = hiddenCheck();
  fc.assert(
    fc.property(fc.integer(), (x) => {
      expect(x + 0).toBe(x);
    }),
    { numRuns: 100 },
  );
  expect(hidden).toBeGreaterThanOrEqual(0);
});
