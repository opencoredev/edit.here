import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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

/**
 * A small explicit-state model checker for `editorMachine`. Detection runs through a deferred
 * actor, so the checker decides when each detection settles (in order, out of order, or by
 * crashing) and interleaves that with every user event and with the toast clock. States are
 * deduplicated by an abstraction of the snapshot and explored breadth-first to MAX_DEPTH; every
 * transition seen is recorded and the tests below check one invariant each over all of them.
 */

const FILES = {
  png: { name: "shot.png", type: "image/png", size: 10 },
  mp4: { name: "clip.mp4", type: "video/mp4", size: 20 },
  pdf: { name: "doc.pdf", type: "application/pdf", size: 30 },
} as const satisfies Record<string, FileLike>;

const STEPS = [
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
type Step = (typeof STEPS)[number];

const MAX_DEPTH = 7;

type Deferred = {
  readonly id: string;
  readonly file: FileLike;
  readonly resolve: (result: DetectFileResult) => void;
  readonly reject: (error: unknown) => void;
  settled: boolean;
};

type Snap = {
  readonly value: EditorStateValue;
  readonly context: EditorContext;
};

type Transition = {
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

function detect(file: FileLike): DetectFileResult {
  const kind = detectMediaKindSync(file);
  return kind === null
    ? { kind: "unsupported", message: `${file.name} rejected` }
    : { kind: "supported", mediaKind: kind };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function isStateValue(value: unknown): value is EditorStateValue {
  return ["idle", "detecting", "editing", "exporting", "error"].includes(String(value));
}

class Harness {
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

function key(h: Harness): string {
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

async function replay(path: readonly Step[]): Promise<Harness> {
  const h = new Harness();
  for (const step of path) await h.apply(step);
  return h;
}

/** Applies one step to a harness that has walked `path` and records the transition. */
async function take(h: Harness, path: readonly Step[], step: Step): Promise<Transition> {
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
const where = (t: Transition) => `${t.path.join(" > ")}`;

/**
 * Model-based fast-check: random walks over the same STEPS through the same deferred-detection
 * harness, with no cap on pending detections, checking each invariant on every transition. Walks
 * mix single steps with short runs that reach the rarer transitions (an export ending, a toast
 * timing out, a rejected file) often enough that every run exercises them.
 */
const CHUNKS: readonly (readonly Step[])[] = [
  ["open:png", "settle:latest"],
  ["open:pdf", "settle:latest"],
  ["export.start", "export.done"],
  ["export.start", "export.failed"],
  ["toast.show", "tick:almost", "tick:1"],
];
const stepsArb: fc.Arbitrary<readonly Step[]> = fc
  .array(
    fc.oneof(
      { arbitrary: fc.constantFrom(...STEPS).map((step) => [step]), weight: 3 },
      { arbitrary: fc.constantFrom(...CHUNKS), weight: 1 },
    ),
    { maxLength: 30, size: "max" },
  )
  .map((chunks) => chunks.flat());
const WALKS = { numRuns: 150 };
const WALK_TIMEOUT = 60_000;

async function walk(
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

/** Asserts that no snapshot a random walk passes through breaks the law. */
async function assertWalkSnaps(breaks: (s: Snap) => boolean): Promise<void> {
  await fc.assert(
    fc.asyncProperty(stepsArb, async (steps) => {
      const { start, transitions: taken } = await walk(steps);
      const bad = [start, ...taken.map((t) => t.after)].filter(breaks);
      expect({ steps, bad }).toEqual({ steps, bad: [] });
    }),
    WALKS,
  );
}

/** Asserts that no transition of a random walk breaks the law, and returns how many it judged. */
async function assertWalkTransitions(
  breaks: (t: Transition) => boolean,
  judged: (t: Transition) => boolean = () => true,
): Promise<number> {
  let count = 0;
  await fc.assert(
    fc.asyncProperty(stepsArb, async (steps) => {
      const { transitions: taken } = await walk(steps);
      count += taken.filter(judged).length;
      expect(taken.filter((t) => judged(t) && breaks(t)).map(where)).toEqual([]);
    }),
    WALKS,
  );
  return count;
}

const breaksSessionLaw = (s: Snap): boolean =>
  (s.value === "idle" && s.context.session !== null) ||
  ((s.value === "editing" || s.value === "exporting") && s.context.session === null);

const breaksErrorLaw = (s: Snap): boolean =>
  (s.context.error !== null) !== (s.value === "error") ||
  (s.value === "error" && s.context.session !== null);

const breaksPendingLaw = (s: Snap): boolean =>
  (s.context.pending !== null) !== (s.value === "detecting");

const breaksExportLabelLaw = (s: Snap): boolean =>
  (s.context.exportLabel !== null) !== (s.value === "exporting");

const changesSnapshot = (t: Transition): boolean =>
  t.after.value !== t.before.value ||
  JSON.stringify(t.after.context) !== JSON.stringify(t.before.context);

function breaksToastSeqLaw(t: Transition): boolean {
  const delta = t.after.context.toastSeq - t.before.context.toastSeq;
  const toast = t.after.context.toast;
  return delta < 0 || delta > 1 || (toast !== null && toast.id !== t.after.context.toastSeq);
}

function breaksSessionChangeLaw(t: Transition): boolean {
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

const isStaleSettle = (t: Transition): boolean =>
  t.settledId !== null && t.settledId !== t.latestOpened;

const SHELL_STEPS = new Set<Step>([
  "toast.show",
  "toast.dismiss:current",
  "toast.dismiss:stale",
  "keybinds.open",
  "keybinds.close",
  "keybinds.toggle",
  "tick:almost",
  "tick:1",
]);

const isShellStep = (t: Transition): boolean => SHELL_STEPS.has(t.step);

const changesState = (t: Transition): boolean => t.after.value !== t.before.value;

function breaksKeybindsLaw(t: Transition): boolean {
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

const breaksStaleDismissLaw = (t: Transition): boolean =>
  t.step === "toast.dismiss:stale" &&
  JSON.stringify(t.after.context) !== JSON.stringify(t.before.context);

function breaksToastTimerLaw(t: Transition): boolean {
  if (!t.step.startsWith("tick:") || t.before.context.toast === null) return false;
  const shouldClear = t.msSinceShowAfter >= TOAST_DURATION_MS;
  return (t.after.context.toast === null) !== shouldClear;
}

const clearsToastOnTick = (t: Transition): boolean =>
  t.step === "tick:1" && t.before.context.toast !== null && t.after.context.toast === null;

const isExportEnd = (t: Transition): boolean =>
  t.before.value === "exporting" && (t.step === "export.done" || t.step === "export.failed");

const breaksExportEndLaw = (t: Transition): boolean =>
  t.after.value !== "editing" ||
  t.after.context.toastSeq !== t.before.context.toastSeq + 1 ||
  t.after.context.toast?.tone !== (t.step === "export.done" ? "success" : "error");

const isUnsupportedRejection = (t: Transition): boolean =>
  t.step === "settle:latest" &&
  t.settledId === t.latestOpened &&
  t.before.value === "detecting" &&
  t.before.context.pending?.file.name === FILES.pdf.name;

const breaksRejectionLaw = (t: Transition): boolean =>
  t.before.context.session === null
    ? t.after.value !== "error" || !(t.after.context.error ?? "").includes(FILES.pdf.name)
    : t.after.value !== "editing" ||
      t.after.context.session !== t.before.context.session ||
      t.after.context.toast?.tone !== "error";

const isNewestCrash = (t: Transition): boolean =>
  t.step === "crash:latest" && t.settledId === t.latestOpened && t.before.value === "detecting";

const isSilentFailure = (t: Transition): boolean =>
  t.after.value !== "error" && t.after.context.toastSeq === t.before.context.toastSeq;

/** The abstract state after each step of a fresh walk, starting state included. */
async function trace(steps: readonly Step[]): Promise<readonly string[]> {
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
const ESCAPE: Record<EditorStateValue, Step> = {
  idle: "keybinds.close",
  detecting: "settle:latest",
  editing: "session.close",
  exporting: "export.done",
  error: "error.dismiss",
};

async function escapeToIdle(h: Harness): Promise<void> {
  for (let i = 0; i < 8 && h.snap().value !== "idle"; i++) await h.apply(ESCAPE[h.snap().value]);
}

type LiveStep = Exclude<Step, "toast.dismiss:stale">;
const LIVE_STEPS = STEPS.filter((s): s is LiveStep => s !== "toast.dismiss:stale");

/** Steps that, from idle with no detection pending, set up a state where the step acts. */
const ENABLE: Record<LiveStep, readonly Step[]> = {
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

describe("editorMachine model check", () => {
  beforeAll(explore, 120_000);

  it(
    "INV-MACH-01: idle never holds a session, and editing and exporting always do",
    async () => {
      expect(allSnaps().filter(breaksSessionLaw)).toEqual([]);
      expect(states.size).toBeGreaterThan(50);
      await assertWalkSnaps(breaksSessionLaw);
    },
    WALK_TIMEOUT,
  );

  it(
    "INV-MACH-02: an error message is set exactly in the error state, which never holds a session",
    async () => {
      expect(allSnaps().filter(breaksErrorLaw)).toEqual([]);
      await assertWalkSnaps(breaksErrorLaw);
    },
    WALK_TIMEOUT,
  );

  it(
    "INV-MACH-03: a pending file is set exactly while detecting",
    async () => {
      expect(allSnaps().filter(breaksPendingLaw)).toEqual([]);
      await assertWalkSnaps(breaksPendingLaw);
    },
    WALK_TIMEOUT,
  );

  it(
    "INV-MACH-04: an export label is set exactly while exporting",
    async () => {
      expect(allSnaps().filter(breaksExportLabelLaw)).toEqual([]);
      await assertWalkSnaps(breaksExportLabelLaw);
    },
    WALK_TIMEOUT,
  );

  it(
    "INV-MACH-05: the toast counter never goes back, rises by at most one per event, and a shown toast carries the latest id",
    async () => {
      expect(transitions.filter(breaksToastSeqLaw).map(where)).toEqual([]);
      await assertWalkTransitions(breaksToastSeqLaw);
    },
    WALK_TIMEOUT,
  );

  it(
    "INV-MACH-06: the session changes only to the newest opened file after it detects as supported, or to null on close",
    async () => {
      expect(transitions.filter(breaksSessionChangeLaw).map(where)).toEqual([]);
      const changes = await assertWalkTransitions(
        breaksSessionChangeLaw,
        (t) => t.after.context.session !== t.before.context.session,
      );
      expect(changes).toBeGreaterThan(0);
    },
    WALK_TIMEOUT,
  );

  it(
    "INV-MACH-07: a detection that settles after a newer file was opened changes nothing",
    async () => {
      const stale = transitions.filter(isStaleSettle);
      expect(stale.length).toBeGreaterThan(0);
      expect(stale.filter(changesSnapshot).map(where)).toEqual([]);
      expect(await assertWalkTransitions(changesSnapshot, isStaleSettle)).toBeGreaterThan(0);
    },
    WALK_TIMEOUT,
  );

  it("INV-MACH-08: from every reachable state the app can get back to idle in a few steps", async () => {
    const stuck: string[] = [];
    for (const { path } of states.values()) {
      const h = await replay(path);
      await escapeToIdle(h);
      if (h.snap().value !== "idle") stuck.push(path.join(" > "));
      h.actor.stop();
    }
    expect(stuck).toEqual([]);
    await fc.assert(
      fc.asyncProperty(stepsArb, async (steps) => {
        const h = await replay(steps);
        await escapeToIdle(h);
        const value = h.snap().value;
        h.actor.stop();
        expect({ steps, value }).toEqual({ steps, value: "idle" });
      }),
      WALKS,
    );
  }, 120_000);

  it(
    "INV-MACH-09: every state is reachable and every event type (bar a stale dismiss) changes the snapshot somewhere",
    async () => {
      expect(new Set(allSnaps().map((s) => s.value))).toEqual(
        new Set(["idle", "detecting", "editing", "exporting", "error"]),
      );
      const live = new Set(transitions.filter(changesSnapshot).map((t) => t.step));
      expect(STEPS.filter((s) => !live.has(s) && s !== "toast.dismiss:stale")).toEqual([]);
      const reached = new Set<EditorStateValue>();
      await fc.assert(
        fc.asyncProperty(stepsArb, fc.constantFrom(...LIVE_STEPS), async (steps, step) => {
          const h = await replay(steps);
          while (h.deferreds.some((d) => !d.settled)) await h.apply("settle:latest");
          await escapeToIdle(h);
          for (const setup of ENABLE[step]) {
            await h.apply(setup);
            reached.add(h.snap().value);
          }
          const t = await take(h, [], step);
          h.actor.stop();
          reached.add(t.after.value);
          expect({ steps, step, live: changesSnapshot(t) }).toEqual({ steps, step, live: true });
        }),
        WALKS,
      );
      expect(reached).toEqual(new Set(["idle", "detecting", "editing", "exporting", "error"]));
    },
    WALK_TIMEOUT,
  );

  it(
    "INV-MACH-10: shell-wide events (toast, keybinds) never change the machine state",
    async () => {
      expect(transitions.filter((t) => isShellStep(t) && changesState(t)).map(where)).toEqual([]);
      expect(await assertWalkTransitions(changesState, isShellStep)).toBeGreaterThan(0);
    },
    WALK_TIMEOUT,
  );

  it(
    "INV-MACH-11: keybinds.open/close set the sheet flag, toggle flips it, and none touches anything else",
    async () => {
      expect(transitions.filter(breaksKeybindsLaw).map(where)).toEqual([]);
      await assertWalkTransitions(breaksKeybindsLaw);
    },
    WALK_TIMEOUT,
  );

  it(
    "INV-MACH-12: a dismiss for an older toast id never clears the toast on screen",
    async () => {
      expect(transitions.filter(breaksStaleDismissLaw).map(where)).toEqual([]);
      await assertWalkTransitions(breaksStaleDismissLaw);
    },
    WALK_TIMEOUT,
  );

  it(
    "INV-MACH-13: a toast stays up until exactly TOAST_DURATION_MS after it was shown, then the clock clears it",
    async () => {
      expect(transitions.some(clearsToastOnTick)).toBe(true);
      expect(transitions.filter(breaksToastTimerLaw).map(where)).toEqual([]);
      let cleared = 0;
      await fc.assert(
        fc.asyncProperty(stepsArb, async (steps) => {
          const { transitions: taken } = await walk(steps);
          cleared += taken.filter(clearsToastOnTick).length;
          expect(taken.filter(breaksToastTimerLaw).map(where)).toEqual([]);
        }),
        WALKS,
      );
      expect(cleared).toBeGreaterThan(0);
    },
    WALK_TIMEOUT,
  );

  it(
    "INV-MACH-14: replaying the same events gives the same state (the machine is deterministic)",
    async () => {
      expect(replayMismatches).toEqual([]);
      await fc.assert(
        fc.asyncProperty(stepsArb, async (steps) => {
          expect(await trace(steps)).toEqual(await trace(steps));
        }),
        WALKS,
      );
    },
    WALK_TIMEOUT,
  );

  it(
    "INV-MACH-15: export ends always return to editing with exactly one new toast of the matching tone",
    async () => {
      const ends = transitions.filter(isExportEnd);
      expect(ends.length).toBeGreaterThan(0);
      expect(ends.filter(breaksExportEndLaw).map(where)).toEqual([]);
      expect(await assertWalkTransitions(breaksExportEndLaw, isExportEnd)).toBeGreaterThan(0);
    },
    WALK_TIMEOUT,
  );

  it(
    "INV-MACH-16: an unsupported newest file with no session open lands in error naming the file; with a session it keeps editing and shows an error toast",
    async () => {
      const rejections = transitions.filter(isUnsupportedRejection);
      expect(rejections.length).toBeGreaterThan(0);
      expect(rejections.filter(breaksRejectionLaw).map(where)).toEqual([]);
      expect(
        await assertWalkTransitions(breaksRejectionLaw, isUnsupportedRejection),
      ).toBeGreaterThan(0);
    },
    WALK_TIMEOUT,
  );

  // onDone shows an error toast for an unsupported file while a session is open, but onError
  // (the read itself failing) only returns to editing: the drop is silently ignored.
  it.fails(
    "CEX-MACH-01: a failed open always tells the user, by the error state or an error toast",
    async () => {
      await fc.assert(
        fc.asyncProperty(stepsArb, async (steps) => {
          const { transitions: taken } = await walk(steps);
          expect(taken.filter((t) => isNewestCrash(t) && isSilentFailure(t)).map(where)).toEqual(
            [],
          );
        }),
        { ...WALKS, examples: [[["open:png", "settle:latest", "open:png", "crash:latest"]]] },
      );
      const failures = transitions.filter(isNewestCrash);
      expect(failures.length).toBeGreaterThan(0);
      expect(failures.filter(isSilentFailure).map(where)).toEqual([]);
    },
    WALK_TIMEOUT,
  );
});
