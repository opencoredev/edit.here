import fc from "fast-check";
import { expect } from "vitest";

export function hiddenCheck(): number {
  return fc.check(
    fc.property(fc.integer(), (x) => {
      expect(x).toBe(7);
    }),
    { numRuns: 50, noGlobalPlugins: true },
  ).numRuns;
}
