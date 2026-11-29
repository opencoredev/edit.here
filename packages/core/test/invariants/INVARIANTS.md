# Core invariants

Each entry names a property of `packages/core` that the code relies on without stating it. An
`INV` entry is checked by a passing property test (fast-check) or an exhaustive model check. A
`CEX` entry is a property the code is expected to keep but does not: its test reproduces the
smallest counterexample found and is marked `it.fails`, so it passes while the bug stands and
turns red once the behavior is fixed (then flip it to an `INV`).

Score: `node packages/core/scripts/invariant-score.mjs` counts the documented IDs whose tests pass.

## Undo history (`operations.ts`: createHistory, pushHistory, undoHistory, redoHistory, canUndo, canRedo)

- **INV-HIST-01** After pushing a new value, undo restores the previous present and redo brings the pushed value back.
- **INV-HIST-02** Whenever `canUndo` holds, `redo(undo(h))` equals `h`.
- **INV-HIST-03** Whenever `canRedo` holds, `undo(redo(h))` equals `h`.
- **INV-HIST-04** `past` never holds more than the limit after any mix of push, undo and redo (redo does not trim, but undo and redo conserve `past + future`).
- **INV-HIST-05** Undo and redo only move the cursor: `past ++ [present] ++ future` is unchanged.
- **INV-HIST-06** Pushing a value other than the present clears the redo future.
- **INV-HIST-07** Pushing the present itself (by `Object.is`) returns the very same history object.
- **INV-HIST-08** Undo and redo return the same object exactly when there is nothing to undo or redo.
- **INV-HIST-09** Over a run of distinct pushes, `past` is exactly the last `limit` earlier presents, oldest first.
- **INV-HIST-10** No history operation mutates its input (checked on deep-frozen stacks).
- **INV-HIST-11** `canUndo`/`canRedo` agree with whether undo/redo move an entry between the stacks.
- **CEX-HIST-01** When `canUndo` holds, undo steps back for every value type. Counterexample: `pushHistory(createHistory(undefined), 1)` has `canUndo` true, but undo returns it unchanged (`past.at(-1) === undefined` is read as "empty"). Impact: none for today's callers, whose states are objects; a generic caller storing `undefined` loses its first state.
- **CEX-HIST-02** When `canRedo` holds, redo steps forward for every value type. Counterexample: `undo(push(createHistory(0), undefined))` has future `[undefined]`, and redo returns it unchanged. Impact: as CEX-HIST-01.
