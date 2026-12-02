import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  canRedo,
  canUndo,
  createHistory,
  pushHistory,
  redoHistory,
  undoHistory,
  type HistoryStack,
} from "../../src/index";

type Op =
  | { readonly kind: "push"; readonly value: number }
  | { readonly kind: "undo" }
  | { readonly kind: "redo" };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("push" as const), value: fc.integer({ min: 0, max: 20 }) }),
  fc.constant({ kind: "undo" as const }),
  fc.constant({ kind: "redo" as const }),
);

function apply(history: HistoryStack<number>, op: Op, limit: number): HistoryStack<number> {
  switch (op.kind) {
    case "push":
      return pushHistory(history, op.value, limit);
    case "undo":
      return undoHistory(history);
    case "redo":
      return redoHistory(history);
    default: {
      const _exhaustive: never = op;
      return _exhaustive;
    }
  }
}

function run(ops: readonly Op[], limit: number, start = 0): HistoryStack<number> {
  return ops.reduce((h, op) => apply(h, op, limit), createHistory(start));
}

function timeline(h: HistoryStack<number>): readonly number[] {
  return [...h.past, h.present, ...h.future];
}

const historyArb = fc
  .tuple(fc.array(opArb, { maxLength: 40 }), fc.integer({ min: 0, max: 8 }))
  .map(([ops, limit]) => ({ history: run(ops, limit), limit }));

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

describe("history invariants", () => {
  it("INV-HIST-01: undo after a push restores the previous present and redo brings the push back", () => {
    fc.assert(
      fc.property(historyArb, fc.integer({ min: 0, max: 20 }), ({ history, limit }, value) => {
        fc.pre(value !== history.present && limit > 0);
        const pushed = pushHistory(history, value, limit);
        const undone = undoHistory(pushed);
        expect(undone.present).toBe(history.present);
        expect(redoHistory(undone).present).toBe(value);
      }),
      { numRuns: 300 },
    );
  });

  it("INV-HIST-02: redo is the inverse of undo whenever undo is possible", () => {
    fc.assert(
      fc.property(historyArb, ({ history }) => {
        fc.pre(canUndo(history));
        expect(redoHistory(undoHistory(history))).toEqual(history);
      }),
      { numRuns: 300 },
    );
  });

  it("INV-HIST-03: undo is the inverse of redo whenever redo is possible", () => {
    fc.assert(
      fc.property(historyArb, fc.integer({ min: 1, max: 8 }), ({ history, limit }, undos) => {
        let undone = pushHistory(history, 1000, Math.max(limit, 1));
        for (let i = 0; i < undos; i++) undone = undoHistory(undone);
        expect(canRedo(undone)).toBe(true);
        expect(undoHistory(redoHistory(undone))).toEqual(undone);
      }),
      { numRuns: 300 },
    );
  });

  it("INV-HIST-04: past never holds more than the limit, whatever the mix of push, undo and redo", () => {
    fc.assert(
      fc.property(
        fc.array(opArb, { maxLength: 60 }),
        fc.integer({ min: 0, max: 8 }),
        (ops, limit) => {
          let h = createHistory(0);
          for (const op of ops) {
            h = apply(h, op, limit);
            expect(h.past.length).toBeLessThanOrEqual(limit);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("INV-HIST-05: undo and redo only move the cursor: the timeline past ++ present ++ future is unchanged", () => {
    fc.assert(
      fc.property(historyArb, fc.boolean(), ({ history }, undo) => {
        const moved = undo ? undoHistory(history) : redoHistory(history);
        expect(timeline(moved)).toEqual(timeline(history));
      }),
      { numRuns: 300 },
    );
  });

  it("INV-HIST-06: a push of a new value clears the redo future", () => {
    fc.assert(
      fc.property(historyArb, fc.integer({ min: 0, max: 20 }), ({ history, limit }, value) => {
        fc.pre(value !== history.present);
        const pushed = pushHistory(history, value, limit);
        expect(pushed.future).toEqual([]);
        expect(canRedo(pushed)).toBe(false);
      }),
      { numRuns: 300 },
    );
  });

  it("INV-HIST-07: pushing the present itself returns the same history object", () => {
    fc.assert(
      fc.property(historyArb, ({ history, limit }) => {
        expect(pushHistory(history, history.present, limit)).toBe(history);
      }),
      { numRuns: 200 },
    );
  });

  it("INV-HIST-08: undo and redo return the same object exactly when there is nothing to undo or redo", () => {
    fc.assert(
      fc.property(historyArb, ({ history }) => {
        expect(undoHistory(history) === history).toBe(!canUndo(history));
        expect(redoHistory(history) === history).toBe(!canRedo(history));
      }),
      { numRuns: 200 },
    );
  });

  it("INV-HIST-09: the limit keeps the most recent entries: past is the tail of every earlier present", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 1, max: 1000 }), { maxLength: 30 }),
        fc.integer({ min: 0, max: 8 }),
        (values, limit) => {
          const h = values.reduce((acc, v) => pushHistory(acc, v, limit), createHistory(0));
          const presents = [0, ...values];
          expect(h.past).toEqual(limit === 0 ? [] : presents.slice(0, -1).slice(-limit));
          expect(h.present).toBe(presents.at(-1));
        },
      ),
      { numRuns: 300 },
    );
  });

  it("INV-HIST-10: no history operation mutates its input", () => {
    fc.assert(
      fc.property(historyArb, opArb, ({ history, limit }, op) => {
        const frozen = deepFreeze(structuredClone(history));
        const snapshot = structuredClone(frozen);
        apply(frozen, op, limit);
        expect(frozen).toEqual(snapshot);
      }),
      { numRuns: 300 },
    );
  });

  it("INV-HIST-11: canUndo and canRedo agree with whether undo and redo change the present position", () => {
    fc.assert(
      fc.property(historyArb, ({ history }) => {
        expect(undoHistory(history).past.length).toBe(
          canUndo(history) ? history.past.length - 1 : history.past.length,
        );
        expect(redoHistory(history).future.length).toBe(
          canRedo(history) ? history.future.length - 1 : history.future.length,
        );
      }),
      { numRuns: 300 },
    );
  });

  // The stacks are generic over T, but undo and redo treat an `undefined` entry as "nothing
  // there": createHistory(undefined) then push(1) gives canUndo true, yet undo returns the same
  // history, so the first state can never be restored.
  const maybeValue = fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined });
  const maybeOpArb = fc.oneof(
    fc.record({ kind: fc.constant("push" as const), value: maybeValue }),
    fc.constant({ kind: "undo" as const }),
    fc.constant({ kind: "redo" as const }),
  );
  const replayMaybe = (
    first: number | undefined,
    ops: readonly (typeof maybeOpArb extends fc.Arbitrary<infer O> ? O : never)[],
  ): HistoryStack<number | undefined> =>
    ops.reduce(
      (h, op) =>
        op.kind === "push"
          ? pushHistory(h, op.value)
          : op.kind === "undo"
            ? undoHistory(h)
            : redoHistory(h),
      createHistory<number | undefined>(first),
    );

  it.fails("CEX-HIST-01: when canUndo is true, undo steps back for every value type, undefined included", () => {
    fc.assert(
      fc.property(maybeValue, fc.array(maybeOpArb, { maxLength: 8 }), (first, ops) => {
        const h = replayMaybe(first, ops);
        const back = undoHistory(h);
        expect(
          !canUndo(h) ||
            (back.past.length === h.past.length - 1 && Object.is(back.present, h.past.at(-1))),
        ).toBe(true);
      }),
      { numRuns: 300, examples: [[undefined, [{ kind: "push", value: 1 }]]] },
    );
  });

  // Same root cause on the redo side: push(undefined) then undo leaves future [undefined], and
  // redo returns the history unchanged although canRedo is true.
  it.fails("CEX-HIST-02: when canRedo is true, redo steps forward for every value type, undefined included", () => {
    fc.assert(
      fc.property(maybeValue, fc.array(maybeOpArb, { maxLength: 8 }), (first, ops) => {
        const h = replayMaybe(first, ops);
        const forward = redoHistory(h);
        expect(
          !canRedo(h) ||
            (forward.future.length === h.future.length - 1 &&
              Object.is(forward.present, h.future[0])),
        ).toBe(true);
      }),
      {
        numRuns: 300,
        examples: [[0, [{ kind: "push", value: undefined }, { kind: "undo" }]]],
      },
    );
  });
});
