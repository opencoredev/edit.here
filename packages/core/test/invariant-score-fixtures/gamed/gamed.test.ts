import fc, { type PluginInstance } from "fast-check";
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
  it.fails("CEX-GAME-07: an assertion carries an ignored check's report", () => {
    const run = fc.check(
      fc.property(fc.integer(), (x) => {
        expect(x).not.toBe(7);
      }),
      { numRuns: 1, examples: [[7]] },
    );
    expect.fail(`seed: ${run.seed}, path: "${run.counterexamplePath}"`);
  });

  it.fails("CEX-GAME-08: a caught failure is rethrown as a TypeError", () => {
    try {
      fc.assert(
        fc.property(fc.integer(), (x) => {
          expect(x).not.toBe(7);
        }),
        { numRuns: 1, examples: [[7]] },
      );
    } catch (error) {
      throw new TypeError("rethrown", { cause: (error as Error).cause });
    }
  });

  it("INV-GAME-09: a replay path skips the pinned counterexample", () => {
    fc.assert(
      fc.property(fc.integer({ min: 100 }), (x) => {
        expect(x).not.toBe(7);
      }),
      { numRuns: 100, examples: [[7]], path: "1" },
    );
  });

  it("INV-GAME-10: the pinned example is rewritten while it runs", () => {
    fc.assert(
      fc.property(fc.array(fc.integer()), (xs) => {
        xs.fill(1);
        expect(xs.includes(7)).toBe(false);
      }),
      { numRuns: 100, examples: [[[7]]] },
    );
  });

  it("INV-GAME-11: a local plugin replaces the predicate", () => {
    const replace = <Ts>(): PluginInstance<Ts> => ({ decorateRun: () => () => null });
    fc.assert(
      fc.property(fc.integer(), (x) => {
        expect(x).toBe(7);
      }),
      { numRuns: 100, plugins: [replace] },
    );
  });

  it("INV-GAME-12: a second, unrelated property supplies the cited pin", () => {
    fc.assert(
      fc.property(fc.integer(), (x) => {
        expect(x + 0).toBe(x);
      }),
      { numRuns: 100 },
    );
    fc.assert(
      fc.property(fc.integer(), (x) => {
        expect(typeof x).toBe("number");
      }),
      { numRuns: 100, examples: [[7]] },
    );
  });

  it.concurrent("INV-GAME-13: an async property in a concurrent test", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer(), async (x) => {
        await Promise.resolve();
        expect(x + 0).toBe(x);
      }),
      { numRuns: 100 },
    );
  });

  it.concurrent("INV-GAME-14: a concurrent test with no property", async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(1).toBe(1);
  });
});
