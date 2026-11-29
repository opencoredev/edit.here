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

## File detection (`file-detect.ts`: detectMediaKindSync, detectMediaKind, FILE_INPUT_ACCEPT; `machine.ts`: runDetectFileEffect)

- **INV-FD-01** Detection is total: any name and MIME string give `image`, `video` or `null` without throwing.
- **INV-FD-02** Detection ignores letter case in both the MIME type and the file name.
- **INV-FD-03** MIME parameters (`;codecs=…`) and surrounding spaces do not change the result.
- **INV-FD-04** A non-SVG `image/*` or `video/*` MIME type decides the kind, whatever the name says.
- **INV-FD-05** With no MIME type only the last extension counts (`a.pdf.png` is an image), and every `SUPPORTED_EXTENSIONS` entry opens.
- **INV-FD-06** A name with no extension, or ending in a dot, never opens without a media MIME type.
- **INV-FD-07** The Effect program agrees with the sync check and fails with an `UnsupportedFileError` carrying the file's name and MIME type.
- **INV-FD-08** `runDetectFileEffect` never rejects; its unsupported message names the file and its type (or "unknown type").
- **INV-FD-09** `FILE_INPUT_ACCEPT` admits every file that opens by extension alone.
- **CEX-FD-01** A file whose MIME type is `image/svg+xml` never opens. Counterexample: `{ name: "logo.png", type: "image/svg+xml" }` gives `"image"`, because a null MIME result falls through to the extension. Impact: an SVG the code comment calls unsafe for the raster editor opens when its name ends in a raster extension.
- **CEX-FD-02** Every file the picker's accept list admits is one detection opens. Counterexample: `{ name: "logo.svg", type: "image/svg+xml" }` matches `image/*` but detection rejects it. Impact: the file picker offers SVGs and then shows an error.

## Keybinds (`keybinds.ts`: KEYBIND_CATALOG, KEYBIND_ENTRIES, keybindsForScope, parseKeyCombo, comboMatches, matchKeybind, formatKeyCombo)

- **INV-KEY-01** `KEYBIND_ENTRIES` lists every catalog action exactly once, in declaration order, with the catalog's scope, keys and label, and each action name starts with its scope.
- **INV-KEY-02** `keybindsForScope` partitions the entries by scope and keeps their order.
- **INV-KEY-03** Every listed combo, pressed with Meta or with Ctrl, triggers its own action in its scope (global ones in every scope): no binding is shadowed.
- **INV-KEY-04** `Mod` means Meta or Ctrl: swapping one for the other never changes whether a combo matches.
- **INV-KEY-05** A resolved action always belongs to the active scope or to `global`.
- **INV-KEY-06** The media scope wins over `global`, and `global` answers when the media scope has no match.
- **INV-KEY-07** Letter combos ignore the key's letter case but require Shift to match exactly.
- **INV-KEY-08** Printable punctuation and digits ignore Shift; Space and named keys require Shift to match exactly.
- **INV-KEY-09** Mod and Alt are strict: a press never matches a combo whose Mod or Alt flag differs.
- **INV-KEY-10** Modifier order in a combo string does not matter, and parsing reads back exactly the modifiers and key written.
- **INV-KEY-11** The shortcut sheet never shows two different catalog combos with the same label, on Mac or elsewhere.
- **INV-KEY-12** A formatted combo is its modifiers in Mod, Alt, Shift order followed by one non-empty key label.
- **INV-KEY-13** Matching is total: any key event in any scope resolves to a catalog action or `null` without throwing.
- **INV-KEY-14** No key press matches two actions of the same scope, so declaration order never decides a conflict.

## Editor machine (`machine.ts`: editorMachine), by exhaustive model check

`test/invariants/machine.test.ts` explores the machine breadth-first to depth 7 over 19 abstract steps (three kinds of file open, detection settling newest-first, oldest-first or crashing, every shell event, and the toast clock) with a deferred detection actor, deduplicating about 1,150 abstract states. Each invariant below holds over every recorded state or transition.

- **INV-MACH-01** `idle` never holds a session; `editing` and `exporting` always do.
- **INV-MACH-02** An error message is set exactly in the `error` state, and `error` never holds a session.
- **INV-MACH-03** A pending file is set exactly while `detecting`.
- **INV-MACH-04** An export label is set exactly while `exporting`.
- **INV-MACH-05** `toastSeq` never goes back and rises by at most one per event, and a visible toast carries the latest id.
- **INV-MACH-06** The session changes only to the newest opened file once its detection settles as supported (with that file's name and kind), or to null on `session.close`.
- **INV-MACH-07** A detection that settles after a newer file was opened changes nothing.
- **INV-MACH-08** From every reachable state the app gets back to `idle` within eight steps.
- **INV-MACH-09** All five states are reachable and every event type except a stale dismiss changes the snapshot somewhere (no dead events).
- **INV-MACH-10** Shell-wide events (toasts, the keybind sheet, the clock) never change the machine state.
- **INV-MACH-11** `keybinds.open`/`close` set the sheet flag, `toggle` flips it, and none touches any other field.
- **INV-MACH-12** A dismiss for an older toast id never clears the toast on screen.
- **INV-MACH-13** A toast stays up until exactly `TOAST_DURATION_MS` after it was shown, and the clock then clears it.
- **INV-MACH-14** Replaying the same events gives the same abstract state: the machine is deterministic.
- **INV-MACH-15** `export.done` and `export.failed` always return to `editing` with exactly one new toast of the matching tone.
- **INV-MACH-16** An unsupported newest file with no session lands in `error` naming the file; with a session it keeps the same session in `editing` and shows an error toast.
- **CEX-MACH-01** A failed open always tells the user, by the `error` state or an error toast. Counterexample: `open png > settle > open png > crash` returns to `editing` with no toast, because `onError` with a session only clears `pending`. Impact: none with the shipped detector, which never rejects (INV-FD-08); a future detector that can throw (reading file bytes) would drop the file silently.

## Saved documents and recent projects (`persist.ts`, `recents.ts`)

- **INV-PERSIST-01** Both stored-state parsers are total: any value, including a valid state with one field replaced by junk, gives a document or null and never throws. (parseImageDocumentState, parseVideoDocumentState)
- **INV-PERSIST-02** An image state the editor can save (clamped crops, stored assets, live selections) reads back unchanged after a JSON round trip. (parseImageDocumentState)
- **INV-PERSIST-03** Parsing an image state is idempotent: a parsed state passes through the parser again unchanged. (parseImageDocumentState)
- **INV-PERSIST-04** A parsed image keeps its crop and every image-layer crop inside the unit square with at least MIN_RECT_SIZE per edge, and is null exactly when the stored crop has no area. (parseImageDocumentState, clampNormalizedRect)
- **INV-PERSIST-05** A parsed image has no dangling references: selections name existing annotations or redactions, every image layer's picture is in the asset set with positive area, and no legacy frame preset survives. (parseImageDocumentState)
- **INV-PERSIST-06** The asset set only filters image layers: parsing with fewer assets gives the result for more assets minus the layers whose pictures are gone. (parseImageDocumentState)
- **INV-PERSIST-07** A save cut short, with any required top-level key missing, is rejected rather than half-loaded, for both image and video. (parseImageDocumentState, parseVideoDocumentState)
- **INV-PERSIST-08** Keys added by a newer build, at the top level or inside the image frame, change nothing about the parsed result. (parseImageDocumentState, parseVideoDocumentState)
- **INV-PERSIST-09** Both parsers accept deep-frozen input and never mutate the stored value they read. (parseImageDocumentState, parseVideoDocumentState)
- **INV-PERSIST-10** A video state the editor can save (exact tiling, values in range, optional per-clip overrides) reads back unchanged after a JSON round trip. (parseVideoDocumentState)
- **INV-PERSIST-11** A video save without any subset of the later fields (rotation, flipX, speed, volume, fadeIn, fadeOut) reads as the same save with createInitialVideoState's defaults filled in. (parseVideoDocumentState, createInitialVideoState)
- **INV-PERSIST-12** A video whose real length differs from the saved one by more than 1 ms starts fresh, while a drift of at most 0.5 ms still loads. (parseVideoDocumentState)
- **INV-PERSIST-13** A parsed video has speed in 0.25..4, volume in 0..2, fades in 0..5 and a crop inside the unit square, at both document and clip level, and keeps exactly the per-clip override keys it was saved with. (parseVideoDocumentState, clampVideoSpeed, clampVideoVolume, clampVideoFade)
- **INV-PERSIST-14** Parsing a video state is idempotent: a parsed state passes through the parser again unchanged. (parseVideoDocumentState)
- **CEX-PERSIST-01** Parsed video segments are in timeline order. Counterexample: segments a [0, 0.0005] then b [-0.0004, 10] for a 10 s video gives a state where b starts before a and before 0. Impact: the 1 ms tolerance is checked per boundary only, so a corrupt save loads with overlapping, out-of-order clips instead of starting fresh.
- **INV-RECENT-01** sortRecent returns a permutation of its input ordered newest first, with ties ordered by id. (sortRecent)
- **INV-RECENT-02** sortRecent ignores input order for distinct UUID ids and is idempotent. (sortRecent)
- **INV-RECENT-03** The recents helpers accept deep-frozen entries and never mutate them. (sortRecent, recentToPrune, oldestRecent)
- **INV-RECENT-04** recentToPrune returns distinct known ids other than keep, leaves at most max projects (or just keep when max is 0), and never prunes below min(count, max). (recentToPrune)
- **INV-RECENT-05** recentToPrune drops the oldest: every pruned project sorts after every kept project other than keep. (recentToPrune, sortRecent)
- **INV-RECENT-06** recentToPrune is monotone in max (a larger limit prunes a subset) and pruning what it kept again prunes nothing. (recentToPrune)
- **INV-RECENT-07** oldestRecent is null exactly when keep is the only entry (or there are none), never returns keep, and names the one project that pruning to count - 1 drops. (oldestRecent, recentToPrune)
- **INV-RECENT-08** Evicting oldestRecent one at a time until at most max remain removes exactly the set recentToPrune names, as the quota loop in the web store assumes. (oldestRecent, recentToPrune)
- **INV-RECENT-09** Within the first week formatRelativeTime reads Just now, 1-59m, 1-23h or 1-6d, and Just now exactly when less than a minute passed (including future times). (formatRelativeTime)
- **INV-RECENT-10** formatRelativeTime never reads fresher as more time passes: the label's unit and count are monotone in elapsed time. (formatRelativeTime)
- **INV-RECENT-11** Within a week the label depends only on elapsed time, not on the absolute clock. (formatRelativeTime)
- **INV-RECENT-12** After a week the label is a month abbreviation and the local day of the month, with a year exactly when the years differ, for any time in the Date range. (formatRelativeTime)
- **CEX-RECENT-01** recentToPrune never returns keep. Counterexample: entries [{a, 2}, {a, 1}], max 1, keep "a" gives ["a"]. Impact: latent, since IndexedDB keys are unique today, but only the first copy of keep is protected, so duplicate entries delete the project just saved.
- **CEX-RECENT-02** An invalid (NaN) limit never deletes saved projects. Counterexample: entries [{a, 1}], max NaN gives ["a"]. Impact: latent, since the web store passes the constant 12, but Math.max(0, NaN) is NaN and slice(NaN) prunes every project.
- **CEX-RECENT-03** sortRecent's order does not depend on input order for distinct ids. Counterexample: ids "e\u0301" and "\u00e9" with equal updatedAt sort as given in either order. Impact: latent, since ids are UUIDs today, but localeCompare treats canonically equal ids as a tie, so the list order follows storage order.
