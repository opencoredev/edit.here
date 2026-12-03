import * as fc from "fast-check";
import { uniformFrameTimes } from "@edit-here/core";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, describe, expect, it, vi } from "vitest";

const dom = await vi.hoisted(async () => {
  // happy-dom, set up from this package rather than by a `@vitest-environment` comment, which
  // resolves it from vitest's own install and so needs it in that commit's lockfile.
  const [{ GlobalWindow }, { populateGlobal }] = await Promise.all([
    import("happy-dom"),
    import("vitest/runtime"),
  ]);
  const window = new GlobalWindow({
    url: "http://localhost:3000",
    console: globalThis.console,
    settings: { disableErrorCapturing: true },
  });
  const globals = populateGlobal(globalThis, window, { bindFunctions: true });
  // Without WAAPI, Motion animates on its own frame loop; happy-dom's cancelled animations reject.
  const animate = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
  Reflect.deleteProperty(Element.prototype, "animate");
  const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  return {
    /** Closes the page and puts back the globals it replaced. */
    async close(): Promise<void> {
      if (animate !== undefined) Object.defineProperty(Element.prototype, "animate", animate);
      await window.happyDOM.close();
      for (const key of globals.keys) Reflect.deleteProperty(globalThis, key);
      for (const [key, descriptor] of globals.originals) {
        Object.defineProperty(globalThis, key, descriptor);
      }
      if (actEnvironment === undefined)
        Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      else Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", actEnvironment);
    },
  };
});

// The filmstrip and waveform decode media in workers; the grips under test never read them.
vi.mock("../../src/editors/video/media-previews", () => ({
  useFilmstrip: () => [],
  useWaveform: () => null,
}));

const { Timeline } = await import("../../src/editors/video/Timeline");
const { createPlayheadStore } = await import("../../src/editors/video/playhead");

const TRACK_WIDTH = 800;

/** A kept span between two cuts, its edges where an earlier split left them. */
const trimmed = fc
  .record({
    fps: fc.constantFrom(24, 25, 29.97, 30, 50, 60),
    duration: fc.integer({ min: 2000, max: 60_000 }),
    a: fc.integer({ min: 1, max: 1_000_000 }),
    b: fc.integer({ min: 1, max: 1_000_000 }),
    edge: fc.constantFrom("in" as const, "out" as const),
    at: fc.integer({ min: 0, max: TRACK_WIDTH }),
  })
  .map(({ fps, duration, a, b, edge, at }) => {
    const seconds = duration / 1000;
    const start = (Math.min(a, b) / 1_000_000) * seconds;
    const end = (Math.max(a, b) / 1_000_000) * seconds;
    return { fps, duration: seconds, trim: { in: start, out: end }, edge, at };
  })
  .filter(({ trim, duration, fps }) => {
    const offFrame = (t: number) => Math.abs(t * fps - Math.round(t * fps)) > 1e-3;
    return (
      trim.in > 0.2 &&
      trim.out < duration - 0.2 &&
      trim.out - trim.in > 0.5 &&
      offFrame(trim.in) &&
      offFrame(trim.out)
    );
  });

describe("fix ec50fcb: pressing a trim grip previews and keeps the committed edge", () => {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, 0, TRACK_WIDTH, 56),
  );
  if (typeof HTMLElement.prototype.setPointerCapture !== "function") {
    HTMLElement.prototype.setPointerCapture = () => {};
  }

  afterAll(async () => {
    vi.restoreAllMocks();
    await dom.close();
  });

  it("a press and release without moving reports the edge exactly where it was", async () => {
    await fc.assert(
      fc.asyncProperty(trimmed, async ({ fps, duration, trim, edge, at }) => {
        const calls: { time: number; phase: string }[] = [];
        const container = document.createElement("div");
        document.body.append(container);
        const root = createRoot(container);
        await act(async () => {
          root.render(
            createElement(Timeline, {
              duration,
              frameRate: fps,
              frames: uniformFrameTimes({ fps, duration }),
              segments: [
                { id: "a", start: 0, end: trim.in, deleted: true },
                { id: "b", start: trim.in, end: trim.out, deleted: false },
                { id: "c", start: trim.out, end: duration, deleted: true },
              ],
              playhead: createPlayheadStore(trim.in),
              file: new File([], "clip.mp4", { type: "video/mp4" }),
              videoTrack: {} as never,
              audioTrack: null,
              aspect: 16 / 9,
              trim,
              onScrub: () => {},
              onTrim: (_edge: string, time: number, phase: string) => calls.push({ time, phase }),
              onToggleSegment: () => {},
            }),
          );
        });
        const grip = container.querySelector<HTMLElement>(
          `[aria-label="${edge === "in" ? "Trim start" : "Trim end"}"]`,
        );
        expect(grip).not.toBeNull();
        const pointer = { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: at };
        await act(async () => {
          grip?.dispatchEvent(new PointerEvent("pointerdown", pointer));
        });
        await act(async () => {
          grip?.dispatchEvent(new PointerEvent("pointerup", pointer));
        });
        act(() => root.unmount());
        container.remove();
        const committed = edge === "in" ? trim.in : trim.out;
        expect(calls.map((c) => c.phase)).toEqual(["start", "end"]);
        expect(calls.map((c) => c.time)).toEqual([committed, committed]);
      }),
      { numRuns: 60 },
    );
  });
});
