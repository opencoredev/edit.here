import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { EditorStateValue } from "../../src/index";
import {
  breaksErrorLaw,
  breaksExportEndLaw,
  breaksExportLabelLaw,
  breaksKeybindsLaw,
  breaksPendingLaw,
  breaksRejectionLaw,
  breaksSessionChangeLaw,
  breaksSessionLaw,
  breaksStaleDismissLaw,
  breaksToastSeqLaw,
  breaksToastTimerLaw,
  changesSnapshot,
  changesState,
  clearsToastOnTick,
  escapeToIdle,
  Harness,
  isExportEnd,
  isNewestCrash,
  isShellStep,
  isSilentFailure,
  isStaleSettle,
  isUnsupportedRejection,
  key,
  laws,
  replay,
  STEPS,
  take,
  where,
  type Snap,
  type Step,
  type Transition,
} from "./machine.laws";
import { runLaws } from "./run-laws";

const consoleWarn = console.warn;

beforeAll(() => {
  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].endsWith("with no matching transition")) return;
    consoleWarn(...args);
  });
});

afterAll(() => {
  vi.restoreAllMocks();
});

runLaws(laws);

// The exhaustive half of the model check: every state reachable within MAX_DEPTH steps, explored
// breadth-first. Not scored (the scorer counts only the laws above), but it backs the same
// invariants on every transition up to that depth.
const MAX_DEPTH = 7;
const transitions: Transition[] = [];
const states = new Map<string, { readonly path: readonly Step[]; readonly snap: Snap }>();
const replayMismatches: string[] = [];

async function explore(): Promise<void> {
  const start = new Harness();
  states.set(key(start), { path: [], snap: start.snap() });
  start.actor.stop();
  let frontier: (readonly Step[])[] = [[]];
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const next: (readonly Step[])[] = [];
    for (const path of frontier) {
      const base = await replay(path);
      const expected = key(base);
      base.actor.stop();
      for (const step of STEPS) {
        const h = await replay(path);
        try {
          if (key(h) !== expected) replayMismatches.push(path.join(" > "));
          if (step.startsWith("open:") && h.deferreds.filter((d) => !d.settled).length >= 2) {
            continue;
          }
          const transition = await take(h, path, step);
          transitions.push(transition);
          const k = key(h);
          if (!states.has(k)) {
            states.set(k, { path: transition.path, snap: transition.after });
            next.push(transition.path);
          }
        } finally {
          h.actor.stop();
        }
      }
    }
    frontier = next;
  }
}

const allSnaps = (): readonly Snap[] => [...states.values()].map((s) => s.snap);

describe("editorMachine exhaustive model check", () => {
  beforeAll(explore, 120_000);

  it("explores more than 50 states and replays every path to the same state", () => {
    expect(states.size).toBeGreaterThan(50);
    expect(replayMismatches).toEqual([]);
  });

  it("holds the state laws in every reachable state", () => {
    for (const breaks of [breaksSessionLaw, breaksErrorLaw, breaksPendingLaw, breaksExportLabelLaw])
      expect(allSnaps().filter(breaks)).toEqual([]);
  });

  it("holds the transition laws on every explored transition", () => {
    for (const breaks of [
      breaksToastSeqLaw,
      breaksSessionChangeLaw,
      breaksKeybindsLaw,
      breaksStaleDismissLaw,
      breaksToastTimerLaw,
    ])
      expect(transitions.filter(breaks).map(where)).toEqual([]);
    expect(transitions.filter((t) => isShellStep(t) && changesState(t)).map(where)).toEqual([]);
    expect(transitions.some(clearsToastOnTick)).toBe(true);
  });

  it("changes nothing on every explored stale settle", () => {
    const stale = transitions.filter(isStaleSettle);
    expect(stale.length).toBeGreaterThan(0);
    expect(stale.filter(changesSnapshot).map(where)).toEqual([]);
  });

  it("gets back to idle from every reachable state", async () => {
    const stuck: string[] = [];
    for (const { path } of states.values()) {
      const h = await replay(path);
      await escapeToIdle(h);
      if (h.snap().value !== "idle") stuck.push(path.join(" > "));
      h.actor.stop();
    }
    expect(stuck).toEqual([]);
  }, 120_000);

  it("reaches all five states, and every live event changes the snapshot somewhere", () => {
    expect(new Set(allSnaps().map((s) => s.value))).toEqual(
      new Set<EditorStateValue>(["idle", "detecting", "editing", "exporting", "error"]),
    );
    const live = new Set(transitions.filter(changesSnapshot).map((t) => t.step));
    expect(STEPS.filter((s) => !live.has(s) && s !== "toast.dismiss:stale")).toEqual([]);
  });

  it("ends every explored export in editing with one toast of the matching tone", () => {
    const ends = transitions.filter(isExportEnd);
    expect(ends.length).toBeGreaterThan(0);
    expect(ends.filter(breaksExportEndLaw).map(where)).toEqual([]);
  });

  it("handles every explored unsupported newest file as the rejection law says", () => {
    const rejections = transitions.filter(isUnsupportedRejection);
    expect(rejections.length).toBeGreaterThan(0);
    expect(rejections.filter(breaksRejectionLaw).map(where)).toEqual([]);
  });

  // The counterexample's exhaustive side: some explored crash of the newest file is silent.
  it("finds a silent failed open among the explored transitions", () => {
    const failures = transitions.filter(isNewestCrash);
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.filter(isSilentFailure).length).toBeGreaterThan(0);
  });
});
