import * as fc from "fast-check";
import { createActor, createAsyncLogic, SimulatedClock } from "xstate";
import {
  detectMediaKindSync,
  editorMachine,
  TOAST_DURATION_MS,
  type DetectFileResult,
  type EditorContext,
  type EditorStateValue,
  type FileLike,
} from "../../src/index";
import { counterexample, law, type Check } from "./law";

/**
 * A small explicit-state model checker for `editorMachine`. Detection runs through a deferred
 * actor, so the checker decides when each detection settles (in order, out of order, or by
 * crashing) and interleaves that with every user event and with the toast clock. States are
 * deduplicated by an abstraction of the snapshot and explored breadth-first to MAX_DEPTH; every
 * transition seen is recorded; machine.test.ts runs that exhaustive check beside the laws below,
 * which judge the same invariants on random walks.
 */

export const FILES = {
  png: { name: "shot.png", type: "image/png", size: 10 },
  mp4: { name: "clip.mp4", type: "video/mp4", size: 20 },
  pdf: { name: "doc.pdf", type: "application/pdf", size: 30 },
} as const satisfies Record<string, FileLike>;

export const STEPS = [
  "open:png",
  "open:mp4",
  "open:pdf",
  "settle:latest",
  "settle:oldest",
  "crash:latest",
  "session.close",
  "export.start",
  "export.done",
  "export.failed",
  "toast.show",
  "toast.dismiss:current",
  "toast.dismiss:stale",
  "keybinds.open",
  "keybinds.close",
  "keybinds.toggle",
  "error.dismiss",
  "tick:almost",
  "tick:1",
] as const;
export type Step = (typeof STEPS)[number];

export const MAX_DEPTH = 7;

export type Deferred = {
  readonly id: string;
  readonly file: FileLike;
  readonly resolve: (result: DetectFileResult) => void;
  readonly reject: (error: unknown) => void;
  settled: boolean;
};

export type Snap = {
  readonly value: EditorStateValue;
  readonly context: EditorContext;
};

export type Transition = {
  readonly path: readonly Step[];
  readonly step: Step;
  readonly before: Snap;
  readonly after: Snap;
  /** Id of the newest file.open before the step, and whether the step settled that newest one. */
  readonly latestOpened: string | null;
  readonly settledId: string | null;
  readonly msSinceShowBefore: number;
  readonly msSinceShowAfter: number;
};

export function detect(file: FileLike): DetectFileResult {
  const kind = detectMediaKindSync(file);
  return kind === null
    ? { kind: "unsupported", message: `${file.name} rejected` }
    : { kind: "supported", mediaKind: kind };
}

export async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

export function isStateValue(value: unknown): value is EditorStateValue {
  return ["idle", "detecting", "editing", "exporting", "error"].includes(String(value));
}

export class Harness {
  readonly clock = new SimulatedClock();
  readonly deferreds: Deferred[] = [];
  private opened = 0;
  private openingId: string | null = null;
  latestOpened: string | null = null;
  msSinceShow = 0;
  readonly actor;

  constructor() {
    const machine = editorMachine.provide({
      actors: {
        detectFile: createAsyncLogic<DetectFileResult, FileLike>({
          run: ({ input }) =>
            new Promise<DetectFileResult>((resolve, reject) => {
              this.deferreds.push({
                id: this.openingId ?? "?",
                file: input,
                resolve,
                reject,
                settled: false,
              });
            }),
        }),
      },
    });
    this.actor = createActor(machine, { clock: this.clock }).start();
  }

  snap(): Snap {
    const s = this.actor.getSnapshot();
    if (!isStateValue(s.value)) throw new Error(`unexpected state ${String(s.value)}`);
    return { value: s.value, context: s.context };
  }

  /** Applies one abstract step; returns the id of the detection it settled, if any. */
  async apply(step: Step): Promise<string | null> {
    const before = this.actor.getSnapshot().context.toastSeq;
    let settledId: string | null = null;
    const unsettled = this.deferreds.filter((d) => !d.settled);
    switch (step) {
      case "open:png":
      case "open:mp4":
      case "open:pdf": {
        this.opened += 1;
        const id = `f${this.opened}`;
        this.openingId = id;
        this.latestOpened = id;
        this.actor.send({
          type: "file.open",
          id,
          file: FILES[step.slice(5) as keyof typeof FILES],
        });
        break;
      }
      case "settle:latest":
      case "settle:oldest":
      case "crash:latest": {
        const target = step === "settle:oldest" ? unsettled[0] : unsettled.at(-1);
        if (target !== undefined) {
          target.settled = true;
          settledId = target.id;
          if (step === "crash:latest") target.reject(new Error("read failed"));
          else target.resolve(detect(target.file));
        }
        break;
      }
      case "session.close":
      case "export.done":
      case "export.failed":
      case "keybinds.open":
      case "keybinds.close":
      case "keybinds.toggle":
      case "error.dismiss":
        this.actor.send(
          step === "export.done" || step === "export.failed"
            ? { type: step, message: step }
            : { type: step },
        );
        break;
      case "export.start":
        this.actor.send({ type: "export.start", label: "Encoding" });
        break;
      case "toast.show":
        this.actor.send({ type: "toast.show", message: "hi", tone: "info" });
        break;
      case "toast.dismiss:current":
      case "toast.dismiss:stale": {
        const seq = this.actor.getSnapshot().context.toastSeq;
        this.actor.send({
          type: "toast.dismiss",
          id: step === "toast.dismiss:current" ? seq : seq - 1,
        });
        break;
      }
      case "tick:almost":
      case "tick:1": {
        const ms = step === "tick:1" ? 1 : TOAST_DURATION_MS - 1;
        this.clock.increment(ms);
        this.msSinceShow += ms;
        break;
      }
      default: {
        const _exhaustive: never = step;
        return _exhaustive;
      }
    }
    await flush();
    if (this.actor.getSnapshot().context.toastSeq !== before) this.msSinceShow = 0;
    return settledId;
  }
}

export function key(h: Harness): string {
  const { value, context } = h.snap();
  const unsettled = h.deferreds.filter((d) => !d.settled);
  return JSON.stringify({
    value,
    session: context.session === null ? null : [context.session.kind, context.session.name],
    pending: context.pending?.file.name ?? null,
    toast:
      context.toast === null
        ? null
        : [
            context.toast.tone,
            context.toast.id === context.toastSeq,
            Math.min(h.msSinceShow, TOAST_DURATION_MS),
          ],
    keybindsOpen: context.keybindsOpen,
    error: context.error !== null,
    exportLabel: context.exportLabel,
    unsettled: unsettled.map((d) => [d.file.name, d.id === h.latestOpened]),
  });
}

export async function replay(path: readonly Step[]): Promise<Harness> {
  const h = new Harness();
  for (const step of path) await h.apply(step);
  return h;
}

/** Applies one step to a harness that has walked `path` and records the transition. */
export async function take(h: Harness, path: readonly Step[], step: Step): Promise<Transition> {
  const before = h.snap();
  const latestOpened = h.latestOpened;
  const msSinceShowBefore = h.msSinceShow;
  const settledId = await h.apply(step);
  return {
    path: [...path, step],
    step,
    before,
    after: h.snap(),
    latestOpened,
    settledId,
    msSinceShowBefore,
    msSinceShowAfter: h.msSinceShow,
  };
}

/**
 * Model-based fast-check: random walks over the same STEPS through the same deferred-detection
 * harness, with no cap on pending detections, checking each invariant on every transition. Walks
 * mix single steps with short runs that reach the rarer transitions (an export ending, a toast
 * timing out, a rejected file) often enough that every run exercises them.
 */
export const CHUNKS: readonly (readonly Step[])[] = [
  ["open:png", "settle:latest"],
  ["open:pdf", "settle:latest"],
  ["export.start", "export.done"],
  ["export.start", "export.failed"],
  ["toast.show", "tick:almost", "tick:1"],
];
export const stepsArb: fc.Arbitrary<readonly Step[]> = fc
  .array(
    fc.oneof(
      { arbitrary: fc.constantFrom(...STEPS).map((step) => [step]), weight: 3 },
      { arbitrary: fc.constantFrom(...CHUNKS), weight: 1 },
    ),
    { maxLength: 30, size: "max" },
  )
  .map((chunks) => chunks.flat());
export const WALKS = 150;

export async function walk(
  steps: readonly Step[],
): Promise<{ readonly start: Snap; readonly transitions: readonly Transition[] }> {
  const h = new Harness();
  const start = h.snap();
  const taken: Transition[] = [];
  try {
    for (const step of steps) taken.push(await take(h, taken.at(-1)?.path ?? [], step));
  } finally {
    h.actor.stop();
  }
  return { start, transitions: taken };
}

export const breaksSessionLaw = (s: Snap): boolean =>
  (s.value === "idle" && s.context.session !== null) ||
  ((s.value === "editing" || s.value === "exporting") && s.context.session === null);

export const breaksErrorLaw = (s: Snap): boolean =>
  (s.context.error !== null) !== (s.value === "error") ||
  (s.value === "error" && s.context.session !== null);

export const breaksPendingLaw = (s: Snap): boolean =>
  (s.context.pending !== null) !== (s.value === "detecting");

export const breaksExportLabelLaw = (s: Snap): boolean =>
  (s.context.exportLabel !== null) !== (s.value === "exporting");

export const changesSnapshot = (t: Transition): boolean =>
  t.after.value !== t.before.value ||
  JSON.stringify(t.after.context) !== JSON.stringify(t.before.context);

export function breaksToastSeqLaw(t: Transition): boolean {
  const delta = t.after.context.toastSeq - t.before.context.toastSeq;
  const toast = t.after.context.toast;
  return delta < 0 || delta > 1 || (toast !== null && toast.id !== t.after.context.toastSeq);
}

export function breaksSessionChangeLaw(t: Transition): boolean {
  const was = t.before.context.session;
  const now = t.after.context.session;
  if (now === was) return false;
  if (now === null) return t.step !== "session.close";
  const file =
    FILES[
      (t.path.filter((s) => s.startsWith("open:")).at(-1) ?? "open:png").slice(
        5,
      ) as keyof typeof FILES
    ];
  return (
    !(t.step === "settle:latest" || t.step === "settle:oldest") ||
    now.id !== t.latestOpened ||
    t.settledId !== t.latestOpened ||
    now.name !== file.name ||
    now.kind !== detectMediaKindSync(file)
  );
}

export const isStaleSettle = (t: Transition): boolean =>
  t.settledId !== null && t.settledId !== t.latestOpened;

export const SHELL_STEPS = new Set<Step>([
  "toast.show",
  "toast.dismiss:current",
  "toast.dismiss:stale",
  "keybinds.open",
  "keybinds.close",
  "keybinds.toggle",
  "tick:almost",
  "tick:1",
]);

export const isShellStep = (t: Transition): boolean => SHELL_STEPS.has(t.step);

export const changesState = (t: Transition): boolean => t.after.value !== t.before.value;

export function breaksKeybindsLaw(t: Transition): boolean {
  if (!t.step.startsWith("keybinds.")) return false;
  const want =
    t.step === "keybinds.open"
      ? true
      : t.step === "keybinds.close"
        ? false
        : !t.before.context.keybindsOpen;
  return (
    t.after.context.keybindsOpen !== want ||
    JSON.stringify({ ...t.after.context, keybindsOpen: want }) !==
      JSON.stringify({ ...t.before.context, keybindsOpen: want })
  );
}

export const breaksStaleDismissLaw = (t: Transition): boolean =>
  t.step === "toast.dismiss:stale" &&
  JSON.stringify(t.after.context) !== JSON.stringify(t.before.context);

export function breaksToastTimerLaw(t: Transition): boolean {
  if (!t.step.startsWith("tick:") || t.before.context.toast === null) return false;
  const shouldClear = t.msSinceShowAfter >= TOAST_DURATION_MS;
  return (t.after.context.toast === null) !== shouldClear;
}

export const clearsToastOnTick = (t: Transition): boolean =>
  t.step === "tick:1" && t.before.context.toast !== null && t.after.context.toast === null;

export const isExportEnd = (t: Transition): boolean =>
  t.before.value === "exporting" && (t.step === "export.done" || t.step === "export.failed");

export const breaksExportEndLaw = (t: Transition): boolean =>
  t.after.value !== "editing" ||
  t.after.context.toastSeq !== t.before.context.toastSeq + 1 ||
  t.after.context.toast?.tone !== (t.step === "export.done" ? "success" : "error");

export const isUnsupportedRejection = (t: Transition): boolean =>
  t.step === "settle:latest" &&
  t.settledId === t.latestOpened &&
  t.before.value === "detecting" &&
  t.before.context.pending?.file.name === FILES.pdf.name;

export const breaksRejectionLaw = (t: Transition): boolean =>
  t.before.context.session === null
    ? t.after.value !== "error" || !(t.after.context.error ?? "").includes(FILES.pdf.name)
    : t.after.value !== "editing" ||
      t.after.context.session !== t.before.context.session ||
      t.after.context.toast?.tone !== "error";

export const isNewestCrash = (t: Transition): boolean =>
  t.step === "crash:latest" && t.settledId === t.latestOpened && t.before.value === "detecting";

export const isSilentFailure = (t: Transition): boolean =>
  t.after.value !== "error" && t.after.context.toastSeq === t.before.context.toastSeq;

/** The abstract state after each step of a fresh walk, starting state included. */
export async function trace(steps: readonly Step[]): Promise<readonly string[]> {
  const h = new Harness();
  const keys = [key(h)];
  for (const step of steps) {
    await h.apply(step);
    keys.push(key(h));
  }
  h.actor.stop();
  return keys;
}

/** The step that leads each state towards idle. */
export const ESCAPE: Record<EditorStateValue, Step> = {
  idle: "keybinds.close",
  detecting: "settle:latest",
  editing: "session.close",
  exporting: "export.done",
  error: "error.dismiss",
};

export async function escapeToIdle(h: Harness): Promise<void> {
  for (let i = 0; i < 8 && h.snap().value !== "idle"; i++) await h.apply(ESCAPE[h.snap().value]);
}

export type LiveStep = Exclude<Step, "toast.dismiss:stale">;
export const LIVE_STEPS = STEPS.filter((s): s is LiveStep => s !== "toast.dismiss:stale");

/** Steps that, from idle with no detection pending, set up a state where the step acts. */
export const ENABLE: Record<LiveStep, readonly Step[]> = {
  "open:png": [],
  "open:mp4": [],
  "open:pdf": [],
  "settle:latest": ["open:png"],
  "settle:oldest": ["open:mp4"],
  "crash:latest": ["open:png"],
  "session.close": ["open:png", "settle:latest"],
  "export.start": ["open:png", "settle:latest"],
  "export.done": ["open:png", "settle:latest", "export.start"],
  "export.failed": ["open:mp4", "settle:latest", "export.start"],
  "toast.show": [],
  "toast.dismiss:current": ["toast.show"],
  "keybinds.open": ["keybinds.close"],
  "keybinds.close": ["keybinds.open"],
  "keybinds.toggle": [],
  "error.dismiss": ["open:pdf", "settle:latest"],
  "tick:almost": ["toast.show", "tick:1"],
  "tick:1": ["toast.show", "tick:almost"],
};

export const where = (t: Transition): string => t.path.join(" > ");

function snapsHold(breaks: (s: Snap) => boolean) {
  return async (steps: readonly Step[], check: Check): Promise<void> => {
    const { start, transitions: taken } = await walk(steps);
    const bad = [start, ...taken.map((t) => t.after)].filter(breaks);
    check.equal({ steps, bad }, { steps, bad: [] });
  };
}

/** Checks every transition of a walk; marks `covers` when one of them is `judged`. */
function transitionsHold(
  breaks: (t: Transition) => boolean,
  judged: (t: Transition) => boolean = () => true,
  covers?: { readonly label: string; readonly when: (t: Transition) => boolean },
) {
  return async (steps: readonly Step[], check: Check): Promise<void> => {
    const { transitions: taken } = await walk(steps);
    if (covers !== undefined && taken.some(covers.when)) check.cover(covers.label);
    check.equal(taken.filter((t) => judged(t) && breaks(t)).map(where), []);
  };
}

const sessionChanges = (t: Transition): boolean =>
  t.after.context.session !== t.before.context.session;

export const laws = [
  law({
    id: "INV-MACH-01",
    claim: "idle never holds a session, and editing and exporting always do",
    arb: stepsArb,
    holds: snapsHold(breaksSessionLaw),
    numRuns: WALKS,
  }),
  law({
    id: "INV-MACH-02",
    claim: "an error message is set exactly in the error state, which never holds a session",
    arb: stepsArb,
    holds: snapsHold(breaksErrorLaw),
    numRuns: WALKS,
  }),
  law({
    id: "INV-MACH-03",
    claim: "a pending file is set exactly while detecting",
    arb: stepsArb,
    holds: snapsHold(breaksPendingLaw),
    numRuns: WALKS,
  }),
  law({
    id: "INV-MACH-04",
    claim: "an export label is set exactly while exporting",
    arb: stepsArb,
    holds: snapsHold(breaksExportLabelLaw),
    numRuns: WALKS,
  }),
  law({
    id: "INV-MACH-05",
    claim:
      "the toast counter never goes back, rises by at most one per event, and a shown toast carries the latest id",
    arb: stepsArb,
    holds: transitionsHold(breaksToastSeqLaw),
    numRuns: WALKS,
  }),
  law({
    id: "INV-MACH-06",
    claim:
      "the session changes only to the newest opened file after it detects as supported, or to null on close",
    arb: stepsArb,
    holds: transitionsHold(breaksSessionChangeLaw, sessionChanges, {
      label: "session change",
      when: sessionChanges,
    }),
    pins: [["open:png", "settle:latest", "open:mp4", "settle:latest", "session.close"]],
    covers: ["session change"],
    numRuns: WALKS,
  }),
  law({
    id: "INV-MACH-07",
    claim: "a detection that settles after a newer file was opened changes nothing",
    arb: stepsArb,
    holds: transitionsHold(changesSnapshot, isStaleSettle, {
      label: "stale settle",
      when: isStaleSettle,
    }),
    pins: [["open:png", "open:mp4", "settle:oldest", "settle:latest"]],
    covers: ["stale settle"],
    numRuns: WALKS,
  }),
  law({
    id: "INV-MACH-08",
    claim: "from every reachable state the app can get back to idle in a few steps",
    arb: stepsArb,
    holds: async (steps, check) => {
      const h = await replay(steps);
      await escapeToIdle(h);
      const value = h.snap().value;
      h.actor.stop();
      check.equal({ steps, value }, { steps, value: "idle" });
    },
    numRuns: WALKS,
  }),
  law({
    id: "INV-MACH-09",
    claim:
      "every state is reachable and every event type (bar a stale dismiss) changes the snapshot somewhere",
    arb: fc.tuple(stepsArb, fc.constantFrom(...LIVE_STEPS)),
    holds: async ([steps, step], check) => {
      const h = await replay(steps);
      while (h.deferreds.some((d) => !d.settled)) await h.apply("settle:latest");
      await escapeToIdle(h);
      for (const setup of ENABLE[step]) {
        await h.apply(setup);
        check.cover(h.snap().value);
      }
      const t = await take(h, [], step);
      h.actor.stop();
      check.cover(t.after.value);
      check.equal({ steps, step, live: changesSnapshot(t) }, { steps, step, live: true });
    },
    covers: ["idle", "detecting", "editing", "exporting", "error"],
    numRuns: WALKS,
  }),
  law({
    id: "INV-MACH-10",
    claim: "shell-wide events (toast, keybinds) never change the machine state",
    arb: stepsArb,
    holds: transitionsHold(changesState, isShellStep, { label: "shell step", when: isShellStep }),
    covers: ["shell step"],
    pins: [["open:png", "toast.show", "keybinds.toggle", "tick:almost", "tick:1"]],
    numRuns: WALKS,
  }),
  law({
    id: "INV-MACH-11",
    claim:
      "keybinds.open/close set the sheet flag, toggle flips it, and none touches anything else",
    arb: stepsArb,
    holds: transitionsHold(breaksKeybindsLaw),
    numRuns: WALKS,
  }),
  law({
    id: "INV-MACH-12",
    claim: "a dismiss for an older toast id never clears the toast on screen",
    arb: stepsArb,
    holds: transitionsHold(breaksStaleDismissLaw),
    numRuns: WALKS,
  }),
  law({
    id: "INV-MACH-13",
    claim:
      "a toast stays up until exactly TOAST_DURATION_MS after it was shown, then the clock clears it",
    arb: stepsArb,
    holds: transitionsHold(breaksToastTimerLaw, () => true, {
      label: "toast expiry",
      when: clearsToastOnTick,
    }),
    pins: [["toast.show", "tick:almost", "tick:1"]],
    covers: ["toast expiry"],
    numRuns: WALKS,
  }),
  law({
    id: "INV-MACH-14",
    claim: "replaying the same events gives the same state (the machine is deterministic)",
    arb: stepsArb,
    holds: async (steps, check) => {
      check.equal(await trace(steps), await trace(steps));
    },
    numRuns: WALKS,
  }),
  law({
    id: "INV-MACH-15",
    claim: "export ends always return to editing with exactly one new toast of the matching tone",
    arb: stepsArb,
    holds: transitionsHold(breaksExportEndLaw, isExportEnd, {
      label: "export end",
      when: isExportEnd,
    }),
    covers: ["export end"],
    pins: [
      ["open:png", "settle:latest", "export.start", "export.done"],
      ["open:mp4", "settle:latest", "export.start", "export.failed"],
    ],
    numRuns: WALKS,
  }),
  law({
    id: "INV-MACH-16",
    claim:
      "an unsupported newest file with no session open lands in error naming the file; with a session it keeps editing and shows an error toast",
    arb: stepsArb,
    holds: transitionsHold(breaksRejectionLaw, isUnsupportedRejection, {
      label: "unsupported rejection",
      when: isUnsupportedRejection,
    }),
    covers: ["unsupported rejection"],
    pins: [
      ["open:pdf", "settle:latest"],
      ["open:png", "settle:latest", "open:pdf", "settle:latest"],
    ],
    numRuns: WALKS,
  }),
  // onDone shows an error toast for an unsupported file while a session is open, but onError
  // (the read itself failing) only returns to editing: the drop is silently ignored.
  counterexample({
    id: "CEX-MACH-01",
    claim: "a failed open always tells the user, by the error state or an error toast",
    arb: fc.tuple(stepsArb),
    holds: async ([steps]) => {
      const { transitions: taken } = await walk(steps);
      return !taken.some((t) => isNewestCrash(t) && isSilentFailure(t));
    },
    pin: [["open:png", "settle:latest", "open:png", "crash:latest"]] satisfies [readonly Step[]],
    numRuns: WALKS,
  }),
];
