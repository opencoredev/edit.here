import { beforeAll, describe, expect, it } from "vitest";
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

const transitions: Transition[] = [];
const states = new Map<string, { readonly path: readonly Step[]; readonly snap: Snap }>();
const replayMismatches: string[] = [];

async function explore(): Promise<void> {
  const start = new Harness();
  states.set(key(start), { path: [], snap: start.snap() });
  let frontier: (readonly Step[])[] = [[]];
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const next: (readonly Step[])[] = [];
    for (const path of frontier) {
      const base = await replay(path);
      const expected = key(base);
      base.actor.stop();
      for (const step of STEPS) {
        const h = await replay(path);
        if (key(h) !== expected) replayMismatches.push(path.join(" > "));
        if (step.startsWith("open:") && h.deferreds.filter((d) => !d.settled).length >= 2) continue;
        const before = h.snap();
        const latestOpened = h.latestOpened;
        const msSinceShowBefore = h.msSinceShow;
        const settledId = await h.apply(step);
        const after = h.snap();
        const childPath = [...path, step];
        transitions.push({
          path: childPath,
          step,
          before,
          after,
          latestOpened,
          settledId,
          msSinceShowBefore,
          msSinceShowAfter: h.msSinceShow,
        });
        const k = key(h);
        h.actor.stop();
        if (!states.has(k)) {
          states.set(k, { path: childPath, snap: after });
          next.push(childPath);
        }
      }
    }
    frontier = next;
  }
}

const allSnaps = (): readonly Snap[] => [...states.values()].map((s) => s.snap);
const where = (t: Transition) => `${t.path.join(" > ")}`;

describe("editorMachine model check", () => {
  beforeAll(explore, 120_000);

  it("INV-MACH-01: idle never holds a session, and editing and exporting always do", () => {
    const bad = allSnaps().filter(
      (s) =>
        (s.value === "idle" && s.context.session !== null) ||
        ((s.value === "editing" || s.value === "exporting") && s.context.session === null),
    );
    expect(bad).toEqual([]);
    expect(states.size).toBeGreaterThan(50);
  });

  it("INV-MACH-02: an error message is set exactly in the error state, which never holds a session", () => {
    const bad = allSnaps().filter(
      (s) =>
        (s.context.error !== null) !== (s.value === "error") ||
        (s.value === "error" && s.context.session !== null),
    );
    expect(bad).toEqual([]);
  });

  it("INV-MACH-03: a pending file is set exactly while detecting", () => {
    expect(
      allSnaps().filter((s) => (s.context.pending !== null) !== (s.value === "detecting")),
    ).toEqual([]);
  });

  it("INV-MACH-04: an export label is set exactly while exporting", () => {
    expect(
      allSnaps().filter((s) => (s.context.exportLabel !== null) !== (s.value === "exporting")),
    ).toEqual([]);
  });

  it("INV-MACH-05: the toast counter never goes back, rises by at most one per event, and a shown toast carries the latest id", () => {
    const bad = transitions.filter((t) => {
      const delta = t.after.context.toastSeq - t.before.context.toastSeq;
      const toast = t.after.context.toast;
      return delta < 0 || delta > 1 || (toast !== null && toast.id !== t.after.context.toastSeq);
    });
    expect(bad.map(where)).toEqual([]);
  });

  it("INV-MACH-06: the session changes only to the newest opened file after it detects as supported, or to null on close", () => {
    const bad = transitions.filter((t) => {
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
    });
    expect(bad.map(where)).toEqual([]);
  });

  it("INV-MACH-07: a detection that settles after a newer file was opened changes nothing", () => {
    const stale = transitions.filter((t) => t.settledId !== null && t.settledId !== t.latestOpened);
    expect(stale.length).toBeGreaterThan(0);
    expect(
      stale
        .filter(
          (t) =>
            t.after.value !== t.before.value ||
            JSON.stringify(t.after.context) !== JSON.stringify(t.before.context),
        )
        .map(where),
    ).toEqual([]);
  });

  it("INV-MACH-08: from every reachable state the app can get back to idle in a few steps", async () => {
    const escape: Record<EditorStateValue, Step> = {
      idle: "keybinds.close",
      detecting: "settle:latest",
      editing: "session.close",
      exporting: "export.done",
      error: "error.dismiss",
    };
    const stuck: string[] = [];
    for (const { path } of states.values()) {
      const h = await replay(path);
      for (let i = 0; i < 8 && h.snap().value !== "idle"; i++)
        await h.apply(escape[h.snap().value]);
      if (h.snap().value !== "idle") stuck.push(path.join(" > "));
      h.actor.stop();
    }
    expect(stuck).toEqual([]);
  }, 120_000);

  it("INV-MACH-09: every state is reachable and every event type (bar a stale dismiss) changes the snapshot somewhere", () => {
    expect(new Set(allSnaps().map((s) => s.value))).toEqual(
      new Set(["idle", "detecting", "editing", "exporting", "error"]),
    );
    const live = new Set(
      transitions
        .filter(
          (t) =>
            t.after.value !== t.before.value ||
            JSON.stringify(t.after.context) !== JSON.stringify(t.before.context),
        )
        .map((t) => t.step),
    );
    expect(STEPS.filter((s) => !live.has(s) && s !== "toast.dismiss:stale")).toEqual([]);
  });

  it("INV-MACH-10: shell-wide events (toast, keybinds) never change the machine state", () => {
    const shell = new Set<Step>([
      "toast.show",
      "toast.dismiss:current",
      "toast.dismiss:stale",
      "keybinds.open",
      "keybinds.close",
      "keybinds.toggle",
      "tick:almost",
      "tick:1",
    ]);
    expect(
      transitions.filter((t) => shell.has(t.step) && t.after.value !== t.before.value).map(where),
    ).toEqual([]);
  });

  it("INV-MACH-11: keybinds.open/close set the sheet flag, toggle flips it, and none touches anything else", () => {
    const bad = transitions.filter((t) => {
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
    });
    expect(bad.map(where)).toEqual([]);
  });

  it("INV-MACH-12: a dismiss for an older toast id never clears the toast on screen", () => {
    const bad = transitions.filter(
      (t) =>
        t.step === "toast.dismiss:stale" &&
        JSON.stringify(t.after.context) !== JSON.stringify(t.before.context),
    );
    expect(bad.map(where)).toEqual([]);
  });

  it("INV-MACH-13: a toast stays up until exactly TOAST_DURATION_MS after it was shown, then the clock clears it", () => {
    const bad = transitions.filter((t) => {
      if (!t.step.startsWith("tick:") || t.before.context.toast === null) return false;
      const shouldClear = t.msSinceShowAfter >= TOAST_DURATION_MS;
      return (t.after.context.toast === null) !== shouldClear;
    });
    expect(
      transitions.some(
        (t) =>
          t.step === "tick:1" && t.before.context.toast !== null && t.after.context.toast === null,
      ),
    ).toBe(true);
    expect(bad.map(where)).toEqual([]);
  });

  it("INV-MACH-14: replaying the same events gives the same state (the machine is deterministic)", () => {
    expect(replayMismatches).toEqual([]);
  });

  it("INV-MACH-15: export ends always return to editing with exactly one new toast of the matching tone", () => {
    const ends = transitions.filter(
      (t) =>
        t.before.value === "exporting" && (t.step === "export.done" || t.step === "export.failed"),
    );
    expect(ends.length).toBeGreaterThan(0);
    const bad = ends.filter(
      (t) =>
        t.after.value !== "editing" ||
        t.after.context.toastSeq !== t.before.context.toastSeq + 1 ||
        t.after.context.toast?.tone !== (t.step === "export.done" ? "success" : "error"),
    );
    expect(bad.map(where)).toEqual([]);
  });

  it("INV-MACH-16: an unsupported newest file with no session open lands in error naming the file; with a session it keeps editing and shows an error toast", () => {
    const rejections = transitions.filter(
      (t) =>
        t.step === "settle:latest" &&
        t.settledId === t.latestOpened &&
        t.before.value === "detecting" &&
        t.before.context.pending?.file.name === FILES.pdf.name,
    );
    expect(rejections.length).toBeGreaterThan(0);
    const bad = rejections.filter((t) =>
      t.before.context.session === null
        ? t.after.value !== "error" || !(t.after.context.error ?? "").includes(FILES.pdf.name)
        : t.after.value !== "editing" ||
          t.after.context.session !== t.before.context.session ||
          t.after.context.toast?.tone !== "error",
    );
    expect(bad.map(where)).toEqual([]);
  });

  // onDone shows an error toast for an unsupported file while a session is open, but onError
  // (the read itself failing) only returns to editing: the drop is silently ignored.
  it.fails("CEX-MACH-01: a failed open always tells the user, by the error state or an error toast", () => {
    const failures = transitions.filter(
      (t) =>
        t.step === "crash:latest" &&
        t.settledId === t.latestOpened &&
        t.before.value === "detecting",
    );
    expect(failures.length).toBeGreaterThan(0);
    const silent = failures.filter(
      (t) => t.after.value !== "error" && t.after.context.toastSeq === t.before.context.toastSeq,
    );
    expect(silent.map(where)).toEqual([]);
  });
});
