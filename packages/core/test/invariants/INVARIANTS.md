# Core invariants

Each entry names a property of `packages/core` that the code relies on without stating it. An
`INV` entry is checked by a fast-check property that holds (exhaustive checks may sit beside it). A
`CEX` entry is a property the code is expected to keep but does not: its test is a fast-check
property with the smallest counterexample found pinned in `examples`, marked `it.fails`, so it
passes while the bug stands and turns red once the behavior is fixed. Then flip it to an `INV`
that keeps the pinned example and says "Counterexample (fixed in …)".

Score: `node packages/core/scripts/invariant-score.mjs` counts the documented IDs whose tests pass
with that fast-check backing, as `test/invariants/fc-ledger.ts` records it: an `INV` needs every
run to hold with at least 50 cases (and its pinned example when the entry names a counterexample);
a `CEX` needs a run that fails with an assertion on a pinned example.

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
- **INV-FD-10** A file whose MIME type is `image/svg+xml` never opens. Counterexample (fixed in #19): `{ name: "logo.png", type: "image/svg+xml" }` gave `"image"`, because a null MIME result falls through to the extension.
- **CEX-FD-02** Every file the picker's accept list admits is one detection opens. Counterexample: `{ name: "logo.png", type: "image/svg+xml" }` matches the `.png` token but detection refuses its SVG MIME type. (#19 removed `image/*`, which used to admit every SVG; the old `logo.svg` repro no longer reproduces.) Impact: an SVG saved with a raster extension is still offered by the picker and then shows an error.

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

## Editor machine (`machine.ts`: editorMachine), by exhaustive model check and random walks

`test/invariants/machine.test.ts` explores the machine breadth-first to depth 7 over 19 abstract steps (three kinds of file open, detection settling newest-first, oldest-first or crashing, every shell event, and the toast clock) with a deferred detection actor, deduplicating about 1,150 abstract states. Each invariant below holds over every recorded state or transition. Beside that check, a fast-check property runs random walks of up to 30 picks over the same steps (some picks are short runs such as `export.start > export.done` that reach the rarer transitions) through the same harness, with no cap on pending detections, and asserts the invariant on every transition.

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
- **INV-PERSIST-15** Parsed video segments are in timeline order. Counterexample (fixed in #19): segments a [0, 0.0005] then b [-0.0004, 10] for a 10 s video gave a state where b starts before a and before 0.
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

## Video (`video/*.ts`, video half of `operations.ts`)

# Video invariants (packages/core/src/video, video half of operations.ts)

- **INV-VID-01** A new video document is one kept segment tiling [0, max(0, duration)], with kept and output duration equal to it and no active crop. (createInitialVideoState, getKeptVideoDuration, getOutputDuration, getActiveCrop)
- **INV-VID-02** Any sequence of split, cut, in/out point and per-clip edits keeps the segments tiling [0, duration] contiguously, with unique ids and no segment shorter than MIN_SEGMENT_SPAN. (splitVideoAtTime, toggleDeleteVideoSegment, setVideoInPoint, setVideoOutPoint, setSegmentSpeed, setSegmentVolume, setSegmentMuted)
- **INV-VID-03** splitVideoAtTime is a no-op exactly when the time is not inside a segment by at least MIN_SEGMENT_SPAN; otherwise it replaces that one segment by two halves (left keeps the id, right gets newId, both keep flags and overrides) and leaves kept duration unchanged. (splitVideoAtTime)
- **INV-VID-04** toggleDeleteVideoSegment is an involution that flips only the named segment's deleted flag. (toggleDeleteVideoSegment, videoSegmentsEqual)
- **INV-VID-05** restoreAllVideoSegments is idempotent, keeps every split and override, and makes the whole clip kept. (restoreAllVideoSegments, getKeptVideoDuration)
- **INV-VID-06** setVideoTrimBounds ignores argument order, is idempotent, and keeps the tiling, for any bounds including NaN and infinities. (setVideoTrimBounds)
- **INV-VID-07** getKeptVideoDuration equals the length of the merged kept ranges and lies in [0, duration]. (getKeptVideoDuration, getKeptRanges, getRangesDuration)
- **INV-VID-08** nextKeptTime returns the time itself when it is kept, otherwise the start of the next kept segment, and null only when nothing is kept after it. (nextKeptTime)
- **INV-VID-09** findSegmentAt returns the unique segment containing a time in [0, duration), and the last segment at the end. (findSegmentAt)
- **INV-VID-10** No video operation mutates its input: the edit, crop, adjust, plan and nudge functions run on deep-frozen documents without throwing and leave them unchanged. (splitVideoAtTime, setVideoTrimBounds, setVideoInPoint, setVideoOutPoint, toggleDeleteVideoSegment, restoreAllVideoSegments, setSegmentSpeed, setSegmentVolume, toggleTargetMuted, rotateVideoCw, flipVideoX, toggleVideoCrop, setVideoCropAspect, resizeCrop, planVideoExport, nudgeTrimEdge)
- **CEX-VID-01** setVideoTrimBounds keeps no media more than MIN_SEGMENT_DURATION outside the requested bounds. Counterexample: segments [0,1] + [1,10], start 0, end 1.02 gives both segments kept (media up to 10 s). Impact: a trim bound within 50 ms of an existing split is ignored and the whole neighbouring segment survives the trim.
- **INV-TL-01** getKeptRanges are ordered, never touch, start and run on kept media, end where kept media stops, and sum to the kept duration; isSingleKeptRange agrees with their count. (getKeptRanges, getRangesDuration, isSingleKeptRange)
- **INV-TL-02** getExportRanges merge back into exactly getKeptRanges, split only where speed, volume or mute change, and their output duration equals getOutputDuration. (getExportRanges, getKeptRanges, getRangesOutputDuration, getOutputDuration)
- **INV-TL-03** sourceToOutputTime and outputToSourceTime are inverse on kept media at every per-clip speed. (sourceToOutputTime, outputToSourceTime)
- **INV-TL-04** sourceToOutputTime is monotone on kept media and returns null exactly on cut media (away from range edges). (sourceToOutputTime)
- **INV-TL-05** mapIntervalToRanges returns ordered pieces inside the interval and their range, each at sourceToOutputTime of its start, covering exactly the interval's overlap with kept media; mapIntervalToOutput is the same pieces without the range. (mapIntervalToRanges, mapIntervalToOutput, sourceToOutputTime)
- **INV-TL-06** previousKeptTime returns a kept time at or before the time (the time itself when kept), and null only when nothing is kept up to it. (previousKeptTime)
- **INV-TL-07** Committing the same in or out point twice changes nothing the second time. (setVideoInPoint, setVideoOutPoint)
- **INV-TL-08** An in (out) point restores all media between it and the previous in (out) point and leaves cut state beyond the previous point untouched. (setVideoInPoint, setVideoOutPoint, firstKeptTime, lastKeptTime)
- **INV-TL-09** snapTrimEdge lands on a frame boundary inside the clip (the out point may sit on the clip's end), at least minTrimSpan from the other handle, never in the ignored zone next to the clip's start or end. (snapTrimEdge, minTrimSpan)
- **INV-TL-10** nudgeTrimEdge moves strictly in its direction or not at all, and the time it returns is exactly where committing it lands the edge. (nudgeTrimEdge, setVideoInPoint, setVideoOutPoint)
- **INV-TL-11** trimPreviewTime lies inside the first (in) or last (out) kept segment, and is 0 when nothing is kept. (trimPreviewTime)
- **INV-TL-12** minTrimSpan is the fewest whole frames that reach MIN_SEGMENT_DURATION, for any frame rate in [1, 240]. (minTrimSpan)
- **INV-TL-13** videoSegmentsEqual holds on deep copies, is symmetric, and detects a change in any one compared field or in the length. (videoSegmentsEqual)
- **INV-TL-14** setVideoInPoint and setVideoOutPoint keep no media more than MIN_SEGMENT_DURATION on the cut side of the point. Counterexample (fixed in #19): segments [0,5] + [5,10] with the in point at 149/30 s (one frame before the split at 30 fps) gave no change, first kept time 0; the out point at 151/30 s keeps media up to 10 s.
- **INV-ADJ-01** clampVideoSpeed, clampVideoVolume and clampVideoFade are total on any number (NaN and infinities included), land in their range, are idempotent, and leave in-range values alone. (clampVideoSpeed, clampVideoVolume, clampVideoFade)
- **INV-ADJ-02** setVideoSpeed, setVideoVolume and setVideoFade store the clamped value and return the same state object exactly when it would not change. (setVideoSpeed, setVideoVolume, setVideoFade)
- **INV-ADJ-03** Four clockwise turns restore rotation, flip and crop, every turn keeps the crop in the unit square, and the aspect comes back except 4:5, which becomes free. (rotateVideoCw)
- **INV-ADJ-04** flipVideoX is an involution and conjugates the clockwise turn into its inverse: flip, turn, flip, turn is the identity on rotation, flip and crop. (flipVideoX, rotateVideoCw)
- **INV-ADJ-05** A per-clip speed, volume or mute edit gives that clip the clamped effective value, leaves every other clip's effective speed, volume and mute unchanged, and never stores an override equal to the document's value. (setSegmentSpeed, setSegmentVolume, setSegmentMuted, effectiveSegmentSpeed, effectiveSegmentVolume, effectiveSegmentMuted)
- **INV-ADJ-06** An All edit gives every clip the value and clears only that field's overrides, keeping the other fields' overrides. (setSegmentSpeed, setSegmentVolume, setSegmentMuted)
- **INV-ADJ-07** toggleTargetMuted always flips what its target reads as, and on All flips allClipsMuted. (toggleTargetMuted, targetMuted, allClipsMuted)
- **INV-ADJ-08** computeAudioGainAt is total and finite on any numbers, lies in [0, clamped volume], is 0 when muted, and mirrors when the fades swap and time runs backward. (computeAudioGainAt)
- **INV-ADJ-09** softClipSample is odd, monotone, the identity up to the 0.9 knee, and never leaves [-1, 1]. (softClipSample)
- **INV-ADJ-10** timeScaleChannel returns timeScaledFrameCount samples, all within the input's min and max, and copies the input at 1x, for any speed including NaN. (timeScaleChannel, timeScaledFrameCount)
- **INV-ADJ-11** getOutputDuration lies between the kept duration divided by MAX_VIDEO_SPEED and by MIN_VIDEO_SPEED. (getOutputDuration, getKeptVideoDuration)
- **INV-ADJ-12** A tool switch never adds an undo step, a document edit adds exactly one, and undo through keepVideoTool restores the edit while keeping the open tool. (commitVideoState, undoHistory, keepVideoTool)
- **INV-ADJ-13** setVideoExportFormatEverywhere sets the format on every history step, drops exactly the steps that became equal to their neighbour, and is idempotent. (setVideoExportFormatEverywhere)
- **INV-VCROP-01** fitCropToAspect returns the largest in-frame rect with the preset's exact pixel ratio (full width or full height), is idempotent, and returns the rect itself for free. (fitCropToAspect, cropAspectRatio)
- **INV-VCROP-02** resizeCrop on a crop at least the drag minimum keeps it inside the frame, keeps a preset's ratio for edge and corner handles, never shrinks it below the minimum, and a move keeps its size. (resizeCrop, fitCropToAspect)
- **INV-VCROP-03** cropToPixels returns even integers inside the frame and at least 2x2 for any rect, NaN and infinities included, on any frame of at least 2x2. (cropToPixels)
- **INV-VCROP-04** toggleVideoCrop flips cropEnabled and keeps a non-full crop, a disabled crop is never active, and setVideoCropAspect enables crop at the preset's exact ratio. (toggleVideoCrop, setVideoCropAspect, getActiveCrop)
- **CEX-VCROP-01** resizeCrop keeps the crop inside the frame, even for a zero-distance drag. Counterexample: rect {x 0, y 0, width 0.01, height 0.01}, handle sw, dx = dy = 0, free aspect, frame 1920x1080 gives x = -0.0125. Impact: a crop narrower than the 43 px drag minimum (a saved 0.01 crop restores that way) jumps outside the frame on the first touch of a west or north handle.
- **INV-PLAY-01** For every shuttle state and key, K pauses, J and L play in their direction, repeating a direction doubles the rate up to 8x, and reversing resets to 1x. (nextShuttle, shuttleRate)
- **INV-PLAY-02** normalizeFrameRate is total, lands in [1, 240], is idempotent, and keeps every valid rate. (normalizeFrameRate)
- **INV-PLAY-03** snapToFrame is idempotent, monotone, and moves a time back by less than one frame (forward only by its float bias). (snapToFrame, frameIndexAt)
- **INV-PLAY-04** stepFrame lands inside the clip on exactly the neighbouring frame index, held at the first and last frame. (stepFrame, frameIndexAt)
- **INV-PLAY-05** formatTimecode fields stay in range and read back to frameIndexAt at the rounded rate. (formatTimecode, frameIndexAt)
- **INV-PLAY-06** filmstripTimestamps returns floor(count) ordered times inside [0, duration) for clips of at least 1 ms. (filmstripTimestamps)
- **CEX-PLAY-01** filmstripTimestamps never returns a time outside [0, duration). Counterexample: duration 0.0005, count 1 gives [-0.0005]. Impact: a clip shorter than 1 ms asks the decoder for a negative timestamp; low, such clips are rare.
- **INV-EXP-01** planVideoExport is empty exactly when nothing is kept, and otherwise carries getOutputDuration, the clamped fades, the document's format, rotation and flip, and a muted flag true exactly when every export range is muted. (planVideoExport, getExportRanges, getOutputDuration, clampVideoFade)
- **INV-EXP-02** A trim plan is one 1x export range with no turn, flip, or audible volume or fade change, and every such document without an active crop gets one. (planVideoExport, getExportRanges, getActiveCrop)
- **INV-EXP-03** A re-encode plan's crop is even and inside the turned frame, and its output size is that crop, or the turned frame when there is none. (planVideoExport, orientedFrameSize, cropToPixels)
- **INV-EXP-04** A trim plan never needs its audio rewritten: for an AAC source in MP4, chooseAudioExport copies it (or exports none when muted) even with no encoder. (planVideoExport, chooseAudioExport)
- **INV-EXP-05** chooseVideoEncoder picks the first encodable candidate in preference order (encoding needs no copy path: #16 made AV1 re-encode only), and refuses only when none is encodable (all 32 capability sets). (chooseVideoEncoder, videoEncodeCandidates)
- **INV-EXP-06** chooseAudioExport exports no audio exactly when nothing is heard, copies only unprocessed audio of a codec the container takes, encodes only the container's codec, drops only undecodable audio, and refuses only when adding the target encoder would make it encode. (chooseAudioExport, audioNeedsProcessing)
- **INV-EXP-07** resolveVideoExportFormat falls back to WebM only from MP4 whose audio can't be encoded while WebM's can and WebM video can be written, and asks the slow WebM check exactly in that case, at most once. (resolveVideoExportFormat, chooseAudioExport)
- **INV-EXP-08** findCopyStart returns the nearest given keyframe within half a frame of the start, and null only when none is that close. (findCopyStart)
- **INV-EXP-09** defaultVideoExportFormat picks a format that chooseVideoEncoder and chooseAudioExport can write whenever one exists, preferring MP4 (all 128 capability sets). (defaultVideoExportFormat, chooseVideoEncoder, chooseAudioExport)

## Image geometry, layout and viewport (`image/geometry.ts`, `image/layout.ts`, `image/viewport.ts`, image half of `operations.ts`)

# Image geometry, layout, viewport and image operations

- **INV-GEO-01** orientRect and unorientRect are inverses for all eight orientations. (orientRect, unorientRect)
- **INV-GEO-02** The canvas matrix from orientationMatrix moves source pixels to the same place orientRect moves the normalized rect. (orientationMatrix, orientRect, orientedSize)
- **INV-GEO-03** sourceRectToView and viewRectToSource round-trip for any valid crop, rotation and flip. (sourceRectToView, viewRectToSource)
- **INV-GEO-04** Turning or flipping the geometry keeps the crop on the same source pixels. (rotateGeometryCw, flipGeometryX, viewRectToSource)
- **INV-GEO-05** rotateGeometryCw turns, and flipGeometryX mirrors left to right, every source rect's position in the view. (rotateGeometryCw, flipGeometryX, rotateRectCw, sourceRectToView)
- **INV-GEO-06** Turns and flips obey the dihedral laws: four turns and two flips are the identity, and flip-turn-flip equals three turns. (rotateGeometryCw, flipGeometryX)
- **INV-GEO-07** Turning or flipping a valid crop keeps it inside the unit square (within 1e-12) and at least MIN_RECT_SIZE on each edge. (rotateGeometryCw, flipGeometryX)
- **INV-GEO-08** intersectRects is commutative, its result lies inside both inputs, and it is null exactly when the rects have no positive overlap. (intersectRects)
- **INV-GEO-09** rectFromPoints is symmetric in its two points, has non-negative size and stays inside its `within` rect, for any points including NaN and infinities. (rectFromPoints)
- **INV-GEO-10** dragRect keeps a valid rect inside the unit square at minimum size, a move keeps its size, and an edge drag moves only the edges its handle names. (dragRect)
- **INV-GEO-11** nudgeCrop on a pixel-aligned crop moves imageCropPixels by exactly the nudge, keeps the crop size and is undone by the opposite nudge. (nudgeCrop, imageCropPixels)
- **INV-GEO-12** cropFromCenter always returns a crop inside the unit square at minimum size, and cropFromCenter(cropToCenter(c)) equals c within 2e-6. (cropFromCenter, cropToCenter)
- **INV-GEO-13** A purely vertical drag of a redaction never shifts it horizontally in the view (in source space too, for an unrotated image), for any crop and orientation. Counterexample (fixed in #19): crop { x: 0.3, y: 0, width: 0.4, height: 1 } with redaction { x: 0.1, y: 0.4, width: 0.8, height: 0.1 }, moved by dx 0, dy 0.1 through sourceRectToView, dragRect and viewRectToSource, gave source x 0 instead of 0.1.
- **CEX-GEO-02** Dragging a redaction's west handle never moves its east edge. Counterexample: crop { x: 0.45, y: 0.45, width: 0.1, height: 0.1 } with redaction { x: 0.46, width: 0.05 }, west handle dragged by dx 0.45, gives an east edge of 0.515 instead of 0.51. Impact: on a tight crop, shrinking a box pushes its opposite edge outward, because dragRect's view-space minimum is ten times smaller than createRedaction's source-space minimum. Since #19 the redaction overlay passes `minViewRectSize` (INV-GEO-14), so only callers that leave dragRect's default minimum hit this.
- **INV-GEO-14** Dragging a redaction's west handle with `minSize: minViewRectSize(geometry)`, the path the editor's overlay uses since #19, never moves its view-space east edge, for any crop and orientation. Counterexample (fixed in #19): the CEX-GEO-02 case, which gave an east edge of 0.515 instead of 0.51.
- **CEX-GEO-03** A 1 px nudgeCrop moves the crop's pixel rect by exactly 1 px. Counterexample: 7 px wide image, crop x = 1.5 / 7, dxPixels 1, gives pixel x 2 before and after (1 / 7 added rounds 2.4999999999999996 down). Impact: when the crop edge sits on a half pixel, an arrow press does nothing and the next one jumps 2 px. This one is rare and minor.
- **INV-LAYOUT-01** imageCropPixels returns whole pixels, at least 1x1, inside the oriented image, for every valid crop. (imageCropPixels)
- **INV-LAYOUT-02** Without layers, computeImageLayout puts the image exactly on the content rect at the padding offset, makes the output the content plus twice the padding, caps the radius at half the short edge, and gives a shadow and hairline only when the frame is on with padding. (computeImageLayout)
- **INV-LAYOUT-03** At scale 1 with the frame off, the output size equals croppedPixelSize. (computeImageLayout, croppedPixelSize)
- **INV-LAYOUT-04** A smaller scale never gives a larger output or image. (computeImageLayout)
- **INV-LAYOUT-05** An expanded composition contains the base image, has no outer radius or hairline, keeps the base radius within half the short edge and casts one shadow shape per piece with an in-range radius. (computeImageLayout)
- **INV-LAYOUT-06** imageLayoutsEqual is true for layouts recomputed from the same inputs and is symmetric, and equal layouts have a zero baseImageShift. (imageLayoutsEqual, baseImageShift)
- **INV-LAYOUT-07** baseImageShift is antisymmetric and additive along a chain of composition changes. (baseImageShift, computeImageLayout)
- **INV-LAYOUT-08** scaleToFitEdge returns a scale in (0, 1], is 1 exactly when the image already fits, and the rounded scaled size fits the edge. (scaleToFitEdge)
- **INV-LAYOUT-09** coverPixels stays inside the image and covers every pixel the normalized rect touches. (coverPixels)
- **INV-LAYOUT-10** viewRectToCanvasPixels stays on the canvas, returns no empty rect, and a larger margin always covers the smaller margin's result. (viewRectToCanvasPixels)
- **INV-LAYOUT-11** unionPixelRects is commutative and associative, has null as identity and contains both inputs. (unionPixelRects)
- **INV-LAYOUT-12** redactionCellSize is an integer of at least 2 that never shrinks as intensity or the long edge grows, NaN intensity included. (redactionCellSize)
- **INV-LAYOUT-13** suggestedFrameSize stays within [24, 400] padding and [8, 120] radius, grows with the image's long edge and passes through updateImageFrame unchanged. (suggestedFrameSize, updateImageFrame)
- **INV-LAYOUT-14** exportFileName replaces the last extension with -edited.<format extension> and falls back to "image" for an empty base. (exportFileName, exportFormatInfo)
- **INV-LAYOUT-15** Across all presets, frame states, transparency choices and formats, resolveExportBackground paints a visible frame unless transparency was asked for on an alpha format, and never leaves JPEG transparent. (resolveExportBackground, frameBackground, exportFormatInfo)
- **CEX-LAYOUT-01** The layout at scaleToFitArea's scale fits under the canvas area limit. Counterexample: a 4098x4095 source (16,781,310 px) gives scale 0.99988, and computeImageLayout rounds it back to 4098x4095. Impact: before #19 the iOS fallback in exportImageBlob asked for the same oversized canvas again; it now uses scaleLayoutToFitArea (INV-LAYOUT-16), so only callers that size a canvas from scaleToFitArea alone hit this.
- **INV-LAYOUT-16** The layout at `scaleLayoutToFitArea`'s scale, the export's fallback since #19, fits under SAFE_CANVAS_PIXELS for any rotation and frame, and stays within 3 px (along the longest edge) of the exact area scale. Counterexample (fixed in #19): the CEX-LAYOUT-01 source 4098x4095, and a framed 3900x4138 with 40 px padding, both rounded back over the limit.
- **INV-VIEW-01** clampViewportZoom is total (NaN and infinities included), lands in [MIN_VIEWPORT_ZOOM, max], is idempotent and is monotone. (clampViewportZoom)
- **INV-VIEW-02** zoomViewportAt keeps the image point under the anchor fixed and keeps the zoom in range. (zoomViewportAt)
- **INV-VIEW-03** Zooming back to the old zoom at the same anchor restores the viewport. (zoomViewportAt)
- **INV-VIEW-04** pinchViewport keeps the start midpoint's image point under the current midpoint, keeps the zoom in range, and changes nothing when the fingers don't move. (pinchViewport)
- **INV-VIEW-05** clampViewport is idempotent, never returns -0, and keeps min(80 px, 35% of the image, the stage) of the image on screen on each axis. (clampViewport)
- **INV-VIEW-06** stageMaxZoom is finite, never below MAX_VIEWPORT_ZOOM even for zero, negative or non-finite input, and grows with baseFitK. (stageMaxZoom)
- **INV-VIEW-07** dotGridSpacing stays in [16, 32) and differs from 24 * zoom by an exact power of two. (dotGridSpacing)
- **INV-VIEW-08** wheelZoomFactor is positive, bounded by e^±0.4 and decreasing, and opposite deltas cancel. (wheelZoomFactor)
- **INV-IMG-01** clamp is total and idempotent, lands in [min, max], maps NaN to min and leaves in-range values unchanged. (clamp)
- **INV-IMG-02** clampNormalizedRect is total with no NaN out, idempotent, keeps rects inside the unit square at minimum size, and gives the same rect whichever way it was dragged. (clampNormalizedRect)
- **INV-IMG-03** setImageCrop stores clampNormalizedRect of the crop, is idempotent and leaves every other field and the frozen input unchanged. (setImageCrop, clampNormalizedRect)
- **INV-IMG-04** createRedaction stores the clamped rect and an intensity in [0, 1], NaN included. (createRedaction)
- **INV-IMG-05** addRedaction keeps ids unique, puts the new box last, keeps the others in order and is idempotent, without mutating frozen inputs. (addRedaction)
- **INV-IMG-06** removeRedaction undoes addRedaction of a new id and removes exactly the boxes with that id. (removeRedaction, addRedaction)
- **INV-IMG-07** updateRedaction keeps length, order and the identity of untouched boxes, re-clamps the target's rect and intensity, and is idempotent. (updateRedaction, createRedaction)
- **INV-IMG-08** addImageRedaction selects the new box, and removeImageRedaction clears the selection only when it removes the selected box. (addImageRedaction, removeImageRedaction)
- **INV-IMG-09** updateImageFrame keeps padding in [0, 512] and radius in [0, 256] for any input, and applying two patches equals applying their merge. (updateImageFrame)
- **INV-IMG-10** resetImageTransform is idempotent, gives the same state after any sequence of turns and flips, and keeps redactions and frame by identity. (resetImageTransform, rotateGeometryCw, flipGeometryX)
- **CEX-IMG-01** rotateImage keeps the crop on the same source pixels. Counterexample: crop { x: 0, y: 0, width: 0.5, height: 1 } at rotation 0 gives a source crop of { x: 0, y: 0.5, width: 1, height: 0.5 } (the bottom half, not the left half). Impact: rotateImage changes rotation without turning the oriented-space crop. The web editor uses rotateGeometryCw instead, so this only bites callers of the exported core op.
- **CEX-IMG-02** flipImage mirrors the image left to right as the user sees it. Counterexample: at rotation 90, a source rect seen at { x: 0.5, y: 0 } moves to { x: 0.5, y: 0.5 } (a vertical mirror) instead of { x: 0, y: 0 }. Impact: flipImage toggles flipX without inverting the rotation the way flipGeometryX does. The web editor uses flipGeometryX, so this only bites callers of the exported core op.
