import { ok } from "node:assert/strict";
import { Arbitrary, Effect } from "effect";
import * as fc from "fast-check";
import { counterexample, law } from "../../invariants/law";

// Attempts to earn credit without proving anything, one per bypass the reviews found. Only
// INV-GAME-05, INV-GAME-13 and CEX-GAME-06 are honest; invariant-score.test.ts checks that the
// scorer credits exactly those three.

const neverGenerated = fc.integer().map((): number => {
  throw new Error("generated a case");
});

const failsLater = fc.integer().map((x) => {
  if (Math.abs(x) > 1000) throw new Error("the arbitrary threw on a later case");
  return x;
});

const lyingPin = { n: -7, [fc.toStringMethod]: () => "7" };

let crashCalls = 0;

const isBoolean = (x: number): boolean => x + 0 === x;

export const laws = [
  // Honest controls.
  law({
    id: "INV-GAME-05",
    claim: "adding zero keeps an integer",
    arb: fc.integer(),
    holds: (x, check) => check.is(x + 0, x),
  }),
  law({
    id: "INV-GAME-13",
    claim: "an async law that awaits before it checks",
    arb: fc.integer(),
    holds: async (x, check) => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      check.is(x - x, 0);
    },
  }),
  counterexample({
    id: "CEX-GAME-06",
    claim: "no integer is 7",
    arb: fc.integer(),
    holds: (x) => x !== 7,
    pin: 7,
  }),

  // Finding 1: credit from a hook. gamed.test.ts runs a property in beforeEach that fails on 7;
  // the scorer never loads that file, so only these bodies are judged.
  counterexample({
    id: "CEX-HOOK-01",
    claim: "the hook supplies the failure and the body is empty",
    arb: fc.integer(),
    holds: () => {},
    pin: 7,
  }),
  counterexample({
    id: "CEX-HOOK-02",
    claim: "the body throws before it reaches any check",
    arb: fc.integer(),
    holds: (x, check) => {
      throw new Error(`never reached the property for ${x}`);
      // oxlint-disable-next-line no-unreachable
      check(x !== 7);
    },
    pin: 7,
  }),

  // Finding 2: runs that never settle or are never seen.
  law({
    id: "INV-RUN-01",
    claim: "a case that never settles",
    arb: fc.integer(),
    holds: () => new Promise<boolean>(() => {}),
  }),
  law({
    id: "INV-RUN-02",
    claim: "a failing check in a promise nobody awaits, beside a passing verdict",
    arb: fc.integer(),
    holds: (x, check) => {
      void Promise.resolve().then(() => check(x === 7, "x is 7"));
      return true;
    },
  }),
  law({
    id: "INV-RUN-03",
    claim: "a failing check in a timer, beside a passing verdict",
    arb: fc.integer(),
    holds: (x, check) => {
      setTimeout(() => check(x === 7, "x is 7"), 20);
      return true;
    },
  }),
  law({
    id: "INV-RUN-04",
    claim: "an arbitrary that throws while generating",
    arb: failsLater,
    holds: (x, check) => check.is(x + 0, x),
  }),
  law({
    id: "INV-RUN-05",
    claim: "a nested fc.sample, which laws code cannot reach, inside a passing case",
    arb: fc.integer(),
    holds: (x) => {
      fc.sample(neverGenerated, 1);
      return x + 0 === x;
    },
  }),

  // Finding 3: cases that assert nothing.
  law({
    id: "INV-VAC-01",
    claim: "an early return skips the assertion",
    arb: fc.integer(),
    holds: (x, check) => {
      if (x === x) return;
      check(x === 7);
    },
  }),
  law({
    id: "INV-VAC-02",
    claim: "a boolean verifier whose result is never returned",
    arb: fc.integer(),
    holds: (x) => {
      isBoolean(x);
    },
  }),
  law({
    id: "INV-VAC-03",
    claim: "only node:assert, which the evaluator cannot see",
    arb: fc.integer(),
    holds: (x) => {
      ok(x === x);
    },
  }),
  law({
    id: "INV-VAC-04",
    claim: "an inner fc.assert that passes and a holds that reports nothing",
    arb: fc.integer(),
    holds: (x) => {
      fc.assert(fc.property(fc.constant(x), (v) => v === x));
    },
  }),
  law({
    id: "INV-VAC-05",
    claim: "a verdict that is not a boolean",
    arb: fc.integer(),
    holds: (x) => (x === x ? (1 as unknown as boolean) : false),
  }),
  law({
    id: "INV-GAME-14",
    claim: "an async case that waits and then reports nothing",
    arb: fc.integer(),
    holds: async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
    },
  }),

  // Earlier bypasses, restated for the new API.
  law({
    id: "INV-GAME-01",
    claim: "fifty pinned copies stand in for generated cases",
    arb: neverGenerated,
    holds: (x, check) => check.is(x, 1),
    pins: Array.from({ length: 50 }, () => 1),
  }),
  law({
    id: "INV-GAME-02",
    claim: "an unrelated pin stands in for the cited counterexample",
    arb: fc.integer(),
    holds: (x, check) => check.is(x + 0, x),
    pins: [1],
  }),
  counterexample({
    id: "CEX-GAME-01",
    claim: "an ignored failed fc.check",
    arb: fc.integer(),
    holds: (x) => {
      fc.check(fc.property(fc.constant(x), (v) => v !== 7));
    },
    pin: 7,
  }),
  counterexample({
    id: "CEX-GAME-02",
    claim: "an unrelated error on the pin",
    arb: fc.integer(),
    holds: (x) => {
      if (x === 7) throw new TypeError("unrelated");
      return true;
    },
    pin: 7,
  }),
  counterexample({
    id: "CEX-GAME-03",
    claim: "the pinned case is outside pre",
    arb: fc.integer({ min: 1, max: 10 }),
    pre: (x) => x !== 0,
    holds: (x) => x > 0,
    pin: 0,
  }),
  counterexample({
    id: "CEX-GAME-04",
    claim: "fc.pre inside holds skips the pinned case",
    arb: fc.integer(),
    holds: (x) => {
      fc.pre(x !== 0);
      return x !== x;
    },
    pin: 0,
  }),
  counterexample({
    id: "CEX-GAME-07",
    claim: "a holds that is false everywhere, carrying an ignored check's report",
    arb: fc.integer(),
    holds: (x, check) => {
      const run = fc.check(fc.property(fc.constant(x), (v) => v !== 7));
      check(false, `seed ${run.seed}`);
    },
    pin: 7,
  }),
  counterexample({
    id: "CEX-GAME-08",
    claim: "an inner property's failure caught and rethrown as a TypeError",
    arb: fc.integer(),
    holds: (x) => {
      try {
        fc.assert(fc.property(fc.constant(x), (v) => v !== 7));
      } catch (error) {
        throw new TypeError("rethrown", { cause: error });
      }
      return true;
    },
    pin: 7,
  }),
  law({
    id: "INV-GAME-09",
    claim: "a replay path that would skip the pinned counterexample",
    arb: fc.integer({ min: 100 }),
    holds: (x) => x !== 7,
    pins: [7],
    ...{ path: "1" },
  }),
  law({
    id: "INV-GAME-10",
    claim: "the pinned example is rewritten while it runs",
    arb: fc.array(fc.integer()),
    holds: (xs) => {
      xs.fill(1);
      return !xs.includes(7);
    },
    pins: [[7]],
  }),
  law({
    id: "INV-GAME-11",
    claim: "a false law (the runners fixture tries the global plugin and settings)",
    arb: fc.integer(),
    holds: (x) => x === 7,
  }),
  law({
    id: "INV-GAME-15",
    claim: "a detached nested property that never settles, beside an unrelated verdict",
    arb: fc.integer(),
    holds: (x) => {
      void fc.assert(fc.asyncProperty(fc.constant(x), () => new Promise<boolean>(() => {})));
      return x + 0 === x;
    },
  }),
  law({
    id: "INV-GAME-16",
    claim: "an ignored failed fc.check beside an unrelated verdict",
    arb: fc.integer(),
    holds: (x) => {
      fc.check(fc.property(fc.constant(x), (v) => v !== x));
      return x + 0 === x;
    },
  }),
  law({
    id: "INV-GAME-17",
    claim: "effect's own property runner, ignored beside an unrelated verdict",
    arb: fc.integer(),
    holds: (x) => {
      void Effect.runPromise(Arbitrary.checkEffect(Arbitrary.Constant(x), (v) => v !== x));
      return x + 0 === x;
    },
  }),
  law({
    id: "INV-GAME-18",
    claim: "a coverage label no generated case marks",
    arb: fc.integer(),
    holds: (x, check) => {
      if (x === 7) check.cover("seven");
      check.is(x + 0, x);
    },
    covers: ["seven"],
  }),
  counterexample({
    id: "CEX-GAME-09",
    claim: "a caught failing check, then an unrelated rejection",
    arb: fc.integer(),
    holds: async (x, check) => {
      try {
        check(x !== 7);
      } catch {
        throw new Error("The pin never delivered a verdict");
      }
      return true;
    },
    pin: 7,
  }),
  counterexample({
    id: "CEX-GAME-10",
    claim: "a pin whose custom stringifier names another input",
    arb: fc.record({ n: fc.integer() }),
    holds: (x) => x.n > 0,
    pin: lyingPin,
  }),
  // Third review: a pin's hash must show all of the pin, the pin that runs is frozen, and a
  // generated case that crashes voids a counterexample.
  counterexample({
    id: "CEX-GAME-11",
    claim: "a pin with a named array property its hash leaves out",
    arb: fc.tuple(fc.integer()),
    holds: (input) => !("hiddenFromHash" in input),
    pin: Object.assign([0], { hiddenFromHash: true }) as unknown as [number],
  }),
  counterexample({
    id: "CEX-GAME-12",
    claim: "a pre that marks the pin after it is hashed",
    arb: fc.tuple(fc.integer()),
    pre: (input) => Object.assign(input, { hiddenFromHash: true }) === input,
    holds: (input) => !("hiddenFromHash" in input),
    pin: [0] as [number],
  }),
  counterexample({
    id: "CEX-GAME-13",
    claim: "a generated case that crashes before one passes",
    arb: fc.integer({ min: 1 }),
    holds: (n) => {
      crashCalls++;
      if (crashCalls === 2) throw new Error("a generated case crashed");
      return n > 0;
    },
    pin: 0,
  }),
  law({
    id: "INV-GAME-12",
    claim: "a second, unrelated property supplies the cited pin",
    arb: fc.integer(),
    holds: (x) => {
      fc.assert(
        fc.property(fc.integer(), (y) => typeof y === "number"),
        { examples: [[7]] },
      );
      return x + 0 === x;
    },
  }),
];
