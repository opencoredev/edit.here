import * as fc from "fast-check";
import {
  canRedo,
  canUndo,
  createHistory,
  pushHistory,
  redoHistory,
  undoHistory,
  type HistoryStack,
} from "../../src/index";
import { counterexample, law } from "./law";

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

// The stacks are generic over T, but undo and redo treat an `undefined` entry as "nothing
// there": createHistory(undefined) then push(1) gives canUndo true, yet undo returns the same
// history, so the first state can never be restored.
const maybeValue = fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined });
type MaybeOp =
  | { readonly kind: "push"; readonly value: number | undefined }
  | { readonly kind: "undo" }
  | { readonly kind: "redo" };
const maybeOpArb: fc.Arbitrary<MaybeOp> = fc.oneof(
  fc.record({ kind: fc.constant("push" as const), value: maybeValue }),
  fc.constant({ kind: "undo" as const }),
  fc.constant({ kind: "redo" as const }),
);
const replayMaybe = (
  first: number | undefined,
  ops: readonly MaybeOp[],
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
const maybeHistoryArb = fc.tuple(maybeValue, fc.array(maybeOpArb, { maxLength: 8 }));

export const laws = [
  law({
    id: "INV-HIST-01",
    claim: "undo after a push restores the previous present and redo brings the push back",
    arb: fc.tuple(historyArb, fc.integer({ min: 0, max: 20 })),
    pre: ([{ history, limit }, value]) => value !== history.present && limit > 0,
    holds: ([{ history, limit }, value], check) => {
      const undone = undoHistory(pushHistory(history, value, limit));
      check.is(undone.present, history.present);
      check.is(redoHistory(undone).present, value);
    },
    numRuns: 300,
  }),
  law({
    id: "INV-HIST-02",
    claim: "redo is the inverse of undo whenever undo is possible",
    arb: historyArb,
    pre: ({ history }) => canUndo(history),
    holds: ({ history }, check) => check.equal(redoHistory(undoHistory(history)), history),
    numRuns: 300,
  }),
  law({
    id: "INV-HIST-03",
    claim: "undo is the inverse of redo whenever redo is possible",
    arb: fc.tuple(historyArb, fc.integer({ min: 1, max: 8 })),
    holds: ([{ history, limit }, undos], check) => {
      let undone = pushHistory(history, 1000, Math.max(limit, 1));
      for (let i = 0; i < undos; i++) undone = undoHistory(undone);
      check(canRedo(undone), "canRedo after an undo");
      check.equal(undoHistory(redoHistory(undone)), undone);
    },
    numRuns: 300,
  }),
  law({
    id: "INV-HIST-04",
    claim: "past never holds more than the limit, whatever the mix of push, undo and redo",
    arb: fc.tuple(fc.array(opArb, { maxLength: 60 }), fc.integer({ min: 0, max: 8 })),
    holds: ([ops, limit], check) => {
      let h = createHistory(0);
      check(h.past.length <= limit, "past within the limit at the start");
      for (const op of ops) {
        h = apply(h, op, limit);
        check(h.past.length <= limit, `past ${h.past.length} within limit ${limit}`);
      }
    },
    numRuns: 300,
  }),
  law({
    id: "INV-HIST-05",
    claim:
      "undo and redo only move the cursor: the timeline past ++ present ++ future is unchanged",
    arb: fc.tuple(historyArb, fc.boolean()),
    holds: ([{ history }, undo], check) =>
      check.equal(timeline(undo ? undoHistory(history) : redoHistory(history)), timeline(history)),
    numRuns: 300,
  }),
  law({
    id: "INV-HIST-06",
    claim: "a push of a new value clears the redo future",
    arb: fc.tuple(historyArb, fc.integer({ min: 0, max: 20 })),
    pre: ([{ history }, value]) => value !== history.present,
    holds: ([{ history, limit }, value], check) => {
      const pushed = pushHistory(history, value, limit);
      check.equal(pushed.future, []);
      check(!canRedo(pushed), "nothing to redo");
    },
    numRuns: 300,
  }),
  law({
    id: "INV-HIST-07",
    claim: "pushing the present itself returns the same history object",
    arb: historyArb,
    holds: ({ history, limit }, check) =>
      check.is(pushHistory(history, history.present, limit), history),
    numRuns: 200,
  }),
  law({
    id: "INV-HIST-08",
    claim: "undo and redo return the same object exactly when there is nothing to undo or redo",
    arb: historyArb,
    holds: ({ history }, check) => {
      check.is(undoHistory(history) === history, !canUndo(history));
      check.is(redoHistory(history) === history, !canRedo(history));
    },
    numRuns: 200,
  }),
  law({
    id: "INV-HIST-09",
    claim: "the limit keeps the most recent entries: past is the tail of every earlier present",
    arb: fc.tuple(
      fc.uniqueArray(fc.integer({ min: 1, max: 1000 }), { maxLength: 30 }),
      fc.integer({ min: 0, max: 8 }),
    ),
    holds: ([values, limit], check) => {
      const h = values.reduce((acc, v) => pushHistory(acc, v, limit), createHistory(0));
      const presents = [0, ...values];
      check.equal(h.past, limit === 0 ? [] : presents.slice(0, -1).slice(-limit));
      check.is(h.present, presents.at(-1));
    },
    numRuns: 300,
  }),
  law({
    id: "INV-HIST-10",
    claim: "no history operation mutates its input",
    arb: fc.tuple(historyArb, opArb),
    holds: ([{ history, limit }, op], check) => {
      const frozen = deepFreeze(structuredClone(history));
      const snapshot = structuredClone(frozen);
      apply(frozen, op, limit);
      check.equal(frozen, snapshot);
    },
    numRuns: 300,
  }),
  law({
    id: "INV-HIST-11",
    claim: "canUndo and canRedo agree with whether undo and redo change the present position",
    arb: historyArb,
    holds: ({ history }, check) => {
      check.is(
        undoHistory(history).past.length,
        canUndo(history) ? history.past.length - 1 : history.past.length,
      );
      check.is(
        redoHistory(history).future.length,
        canRedo(history) ? history.future.length - 1 : history.future.length,
      );
    },
    numRuns: 300,
  }),
  counterexample({
    id: "CEX-HIST-01",
    claim: "when canUndo is true, undo steps back for every value type, undefined included",
    arb: maybeHistoryArb,
    holds: ([first, ops]) => {
      const h = replayMaybe(first, ops);
      const back = undoHistory(h);
      return (
        !canUndo(h) ||
        (back.past.length === h.past.length - 1 && Object.is(back.present, h.past.at(-1)))
      );
    },
    pin: [undefined, [{ kind: "push", value: 1 }]],
    numRuns: 300,
  }),
  // Same root cause on the redo side: push(undefined) then undo leaves future [undefined], and
  // redo returns the history unchanged although canRedo is true.
  counterexample({
    id: "CEX-HIST-02",
    claim: "when canRedo is true, redo steps forward for every value type, undefined included",
    arb: maybeHistoryArb,
    holds: ([first, ops]) => {
      const h = replayMaybe(first, ops);
      const forward = redoHistory(h);
      return (
        !canRedo(h) ||
        (forward.future.length === h.future.length - 1 && Object.is(forward.present, h.future[0]))
      );
    },
    pin: [0, [{ kind: "push", value: undefined }, { kind: "undo" }]],
    numRuns: 300,
  }),
];
