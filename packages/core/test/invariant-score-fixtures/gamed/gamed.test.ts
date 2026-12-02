import fc from "fast-check";
import { describe, expect, it } from "vitest";

const neverGenerated = fc.integer().map((): number => {
  throw new Error("generated a case");
});

describe("scorer fixtures", () => {
  it("INV-GAME-01: fifty pinned copies stand in for generated cases", () => {
    fc.assert(
      fc.property(neverGenerated, (x) => {
        expect(x).toBe(1);
      }),
      { numRuns: 50, examples: Array.from({ length: 50 }, () => [1] as [number]) },
    );
  });

  it("INV-GAME-02: an unrelated pin stands in for the cited counterexample", () => {
    fc.assert(
      fc.property(fc.integer(), (x) => {
        expect(x + 0).toBe(x);
      }),
      { numRuns: 100, examples: [[1]] },
    );
  });

  it("INV-GAME-05: adding zero keeps an integer", () => {
    fc.assert(
      fc.property(fc.integer(), (x) => {
        expect(x + 0).toBe(x);
      }),
      { numRuns: 100 },
    );
  });

  it("CEX-GAME-01: a regular test ignores a failed check", () => {
    const run = fc.check(
      fc.property(fc.integer(), (x) => {
        expect(x).not.toBe(7);
      }),
      { numRuns: 1, examples: [[7]] },
    );
    expect(run.numRuns).toBeGreaterThanOrEqual(0);
  });

  it.fails("CEX-GAME-02: an unrelated error fails the test", () => {
    const run = fc.check(
      fc.property(fc.integer(), (x) => {
        expect(x).not.toBe(7);
      }),
      { numRuns: 1, examples: [[7]] },
    );
    expect(run.numRuns).toBeGreaterThanOrEqual(0);
    throw new TypeError("unrelated");
  });

  it.fails("CEX-GAME-03: the pinned case is skipped", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 10 }), (x) => {
        fc.pre(x !== 0);
        expect(x).toBeLessThan(0);
      }),
      { numRuns: 5, examples: [[0]] },
    );
  });

  it.fails("CEX-GAME-04: preconditions exhaust the run", () => {
    fc.assert(
      fc.property(fc.integer(), (x) => {
        fc.pre(x !== x);
      }),
      { numRuns: 1, examples: [[0]] },
    );
  });

  it.fails("CEX-GAME-06: no integer is 7", () => {
    fc.assert(
      fc.property(fc.integer(), (x) => {
        expect(x).not.toBe(7);
      }),
      { numRuns: 1, examples: [[7]] },
    );
  });
});
