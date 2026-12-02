import { createImageDocument } from "@edit-here/core";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import * as fc from "fast-check";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createCanvasDraftStore } from "../../src/editors/image/canvas-draft";
import type { EditorCommonProps } from "../../src/editors/types";

/**
 * Regression for eaca9ef: the image editor waits for Inter, but at most 3 seconds, so whatever
 * Inter does the editor is up by 3000ms after the file opens. A press with the text tool takes
 * effect on the press itself: a text box never pops up later, when Inter happens to finish or
 * time passes. Once Inter has settled (loaded or failed), a press on the image opens a box.
 *
 * Each run boots the shell afresh, since its editor chunk and the font state load once per page,
 * so runs are few. Time on the page is a fake clock the test moves; only React's reveal of a
 * resolved Suspense boundary runs on real time.
 */

/** Longest the image editor may take to open, from the moment the file opens. */
const MAX_WAIT_MS = 3000;

const stage = await vi.hoisted(async () => {
  // happy-dom, set up from this package rather than by a `@vitest-environment` comment, which
  // resolves it from vitest's own install and so needs it in that commit's lockfile.
  const [{ GlobalWindow }, { populateGlobal }] = await Promise.all([
    import("happy-dom"),
    import("vitest/runtime"),
  ]);
  const realSetTimeout = globalThis.setTimeout.bind(globalThis);
  const selfDescriptors = (["window", "self", "top", "parent"] as const).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  const window = new GlobalWindow({
    url: "http://localhost:3000",
    console: globalThis.console,
    settings: { disableErrorCapturing: true },
  });
  const { keys, originals } = populateGlobal(globalThis, window, {
    bindFunctions: true,
    additionalKeys: [
      "Request",
      "Response",
      "MessagePort",
      "fetch",
      "Headers",
      "AbortController",
      "AbortSignal",
      "URL",
      "URLSearchParams",
      "FormData",
    ],
  });
  // Without WAAPI, Motion animates on its own frame loop; happy-dom's cancelled animations reject.
  const animate = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
  Reflect.deleteProperty(Element.prototype, "animate");
  const teardown = async (): Promise<void> => {
    if (animate !== undefined) Object.defineProperty(Element.prototype, "animate", animate);
    await window.happyDOM.close();
    for (const key of keys) Reflect.deleteProperty(globalThis, key);
    for (const [key, descriptor] of originals) Object.defineProperty(globalThis, key, descriptor);
    for (const [key, descriptor] of selfDescriptors) {
      if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
      else Object.defineProperty(globalThis, key, descriptor);
    }
  };
  const overlay: {
    current: typeof import("../../src/editors/image/AnnotationOverlay").AnnotationOverlay | null;
  } = { current: null };
  return { overlay, renders: { count: 0 }, realSetTimeout, teardown };
});

/**
 * The image editor decodes and draws with canvas, which happy-dom lacks. This stand-in hosts
 * the real annotation overlay with the text tool picked, as the editor's stage does, and counts
 * its renders: once React has rendered it, the editor chunk has resolved.
 */
vi.mock("../../src/editors/image/ImageEditor", () => ({
  ImageEditor: (_props: EditorCommonProps) => {
    stage.renders.count += 1;
    const Overlay = stage.overlay.current;
    if (Overlay === null) return null;
    const source = { width: 1200, height: 800 };
    const base = createImageDocument(source);
    return createElement(Overlay, {
      tool: "text",
      source,
      base,
      shown: base,
      draft: createCanvasDraftStore(),
      onCommit: () => {},
      onSelect: () => {},
    });
  },
}));

/** Canvas text metrics don't exist here; a fixed advance per character stands in for them. */
vi.mock("../../src/editors/image/render", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/editors/image/render")>()),
  measureAnnotationText: (text: string, fontSize: number) => text.length * fontSize * 0.6,
}));

type Outcome = "loaded" | "failed";

/** A document.fonts with Inter loading until the test settles it, and its restore. */
function installFonts(): {
  readonly settle: (outcome: Outcome) => void;
  readonly restore: () => void;
} {
  const previous = Object.getOwnPropertyDescriptor(document, "fonts");
  const fonts = new EventTarget();
  let status: "loading" | Outcome = "loading";
  let finish: {
    readonly resolve: (faces: readonly unknown[]) => void;
    readonly reject: (error: Error) => void;
  } | null = null;
  const load = new Promise<readonly unknown[]>((resolve, reject) => {
    finish = { resolve, reject };
  });
  load.catch(() => {});
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: Object.assign(fonts, {
      ready: load.catch(() => []),
      check: () => status !== "loading",
      load: () => load,
      forEach: () => {},
    }),
  });
  return {
    settle(outcome) {
      if (status !== "loading") return;
      status = outcome;
      if (outcome === "loaded") {
        finish?.resolve([{ family: "Sidebar Inter" }]);
        fonts.dispatchEvent(
          Object.assign(new Event("loadingdone"), { fontfaces: [{ family: '"Sidebar Inter"' }] }),
        );
      } else {
        finish?.reject(new Error("NetworkError: Inter failed to load"));
      }
    },
    restore() {
      if (previous === undefined) Reflect.deleteProperty(document, "fonts");
      else Object.defineProperty(document, "fonts", previous);
    },
  };
}

const PNG_HEADER = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1,
  0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89,
]);

/**
 * Runs what the page has queued without moving the fake clock: due fake timers, promise
 * reactions, and React's scheduler, which runs on the real setImmediate.
 */
async function turn(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Takes up to turns page turns until done holds; no time passes on the fake clock. */
async function turnsUntil(done: () => boolean, turns: number): Promise<boolean> {
  for (let i = 0; i < turns && !done(); i += 1) await turn();
  return done();
}

/**
 * Waits up to ms of real time, with the fake clock still, until done holds. React reveals
 * content that replaced a Suspense fallback on a real timer of up to 300ms.
 */
async function realUntil(done: () => boolean, ms: number): Promise<boolean> {
  const deadline = performance.now() + ms;
  while (!done() && performance.now() < deadline) {
    await turn();
    await new Promise<void>((resolve) => stage.realSetTimeout(resolve, 5));
  }
  return done();
}

const editing = (): boolean => document.querySelector('[data-state="editing"]') !== null;
const overlaySurface = (): Element | null => document.querySelector('[role="application"]');
const textBoxes = (): number => document.querySelectorAll("main textarea").length;

/** Where a press landed: the editor's surface, or the shell's main area while it opens. */
type PressTarget = "surface" | "main";

/** A primary-button press on the open image: its surface when the editor is up, else main. */
function press(): PressTarget {
  const surface = overlaySurface();
  const target = surface ?? document.querySelector("main");
  if (target === null) throw new Error("the shell has no main area");
  target.dispatchEvent(
    new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 1 }),
  );
  return surface === null ? "main" : "surface";
}

/** Something that happens atMs after the file opens. */
type Step =
  | { readonly kind: "press"; readonly atMs: number }
  | { readonly kind: "settle"; readonly atMs: number; readonly outcome: Outcome }
  | { readonly kind: "deadline"; readonly atMs: number };

const settleStep: fc.Arbitrary<Extract<Step, { readonly kind: "settle" }> | null> = fc.option(
  fc.record({
    kind: fc.constant("settle" as const),
    atMs: fc.integer({ min: 0, max: 8000 }),
    outcome: fc.constantFrom<Outcome>("loaded", "failed"),
  }),
  { nil: null, freq: 4 },
);
const pressSteps: fc.Arbitrary<readonly Step[]> = fc.array(
  fc.record({ kind: fc.constant("press" as const), atMs: fc.integer({ min: 0, max: 6000 }) }),
  { minLength: 1, maxLength: 4 },
);

/** Cancels an open text box the way a visitor does, with Escape. */
function cancelTextBox(): void {
  const box = document.querySelector("main textarea");
  box?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  );
}

describe("fix eaca9ef: the image editor waits at most 3s for Inter, and text opens on the press", () => {
  afterAll(async () => {
    // Let React finish what the last unmount queued before the window goes away.
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    await stage.teardown();
  });

  it("is up by 3000ms, opens a text box only on a press, and opens one once Inter settles", async () => {
    await fc.assert(
      fc.asyncProperty(settleStep, pressSteps, async (settle, presses) => {
        vi.resetModules();
        vi.stubGlobal("indexedDB", new IDBFactory());
        vi.stubGlobal("IDBKeyRange", IDBKeyRange);
        stage.renders.count = 0;
        const fonts = installFonts();
        const container = document.createElement("div");
        document.body.append(container);
        const root = createRoot(container);
        try {
          // The editor chunk is warm, so opening it waits on nothing but what App adds.
          const [{ App }, { AnnotationOverlay }] = await Promise.all([
            import("../../src/App"),
            import("../../src/editors/image/AnnotationOverlay"),
            import("../../src/editors/image/ImageEditor"),
          ]);
          stage.overlay.current = AnnotationOverlay;
          vi.useFakeTimers({
            toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
          });
          root.render(createElement(App));
          await realUntil(() => document.querySelector('input[type="file"]') !== null, 10_000);
          const input = document.querySelector('input[type="file"]');
          if (!(input instanceof HTMLInputElement)) throw new Error("the shell has no file input");
          const file = new File([PNG_HEADER], "photo.png", { type: "image/png" });
          Object.defineProperty(input, "files", { configurable: true, value: [file] });
          // The file opens at 0ms on the fake clock, which moves only below.
          input.dispatchEvent(new Event("change", { bubbles: true }));
          if (!(await realUntil(editing, 10_000)))
            throw new Error("the shell never opened the image");
          await turnsUntil(() => stage.renders.count > 0, 400);
          const steps = [
            ...(settle === null ? [] : [settle]),
            { kind: "deadline" as const, atMs: MAX_WAIT_MS },
            ...presses,
          ].toSorted((a, b) => a.atMs - b.atMs);
          let clockMs = 0;
          for (const step of steps) {
            const waited = textBoxes();
            await vi.advanceTimersByTimeAsync(step.atMs - clockMs);
            clockMs = step.atMs;
            await turnsUntil(() => false, 20);
            const sawWaiting = textBoxes() > waited ? "box opened" : "no box";
            expect(`${clockMs}ms waiting: ${sawWaiting}`).toBe(`${clockMs}ms waiting: no box`);
            const before = textBoxes();
            const opened = () => (textBoxes() > before ? "box opened" : "no box");
            let seen: { readonly observed: string; readonly allowed: string };
            switch (step.kind) {
              case "deadline": {
                const up = await realUntil(() => overlaySurface() !== null, 2_000);
                seen = {
                  observed: `${clockMs}ms: editor ${up ? "up" : "down"}`,
                  allowed: `${clockMs}ms: editor up`,
                };
                break;
              }
              case "settle": {
                fonts.settle(step.outcome);
                await turnsUntil(() => false, 20);
                seen = {
                  observed: `${clockMs}ms ${step.outcome}: ${opened()}`,
                  allowed: `${clockMs}ms ${step.outcome}: no box`,
                };
                break;
              }
              case "press": {
                const pressedOn = press();
                await turnsUntil(() => false, 20);
                const observed = `${clockMs}ms ${pressedOn} press: ${opened()}`;
                // A press on the open editor may open a box; nothing else may.
                seen = {
                  observed,
                  allowed:
                    pressedOn === "surface" ? observed : `${clockMs}ms ${pressedOn} press: no box`,
                };
                break;
              }
              default: {
                const _exhaustive: never = step;
                return _exhaustive;
              }
            }
            expect(seen.observed).toBe(seen.allowed);
          }
          if (settle === null) return;
          // Inter has settled: with any open box cancelled, a press on the image opens one.
          cancelTextBox();
          await turnsUntil(() => textBoxes() === 0, 40);
          if (!(await realUntil(() => overlaySurface() !== null, 2_000)))
            throw new Error("the editor is not up after Inter settled");
          const pressedOn = press();
          await turnsUntil(() => textBoxes() > 0, 40);
          expect(`${pressedOn} press, ${settle.outcome}: ${textBoxes()} boxes`).toBe(
            `surface press, ${settle.outcome}: 1 boxes`,
          );
        } finally {
          root.unmount();
          await turnsUntil(() => false, 10);
          container.remove();
          vi.useRealTimers();
          vi.unstubAllGlobals();
          fonts.restore();
          stage.overlay.current = null;
        }
      }),
      // A run boots the whole shell, so a counterexample is reported as found, unshrunk. The
      // example always presses before Inter settles, where a deferred text box would show up.
      {
        numRuns: 4,
        endOnFailure: true,
        examples: [
          [{ kind: "settle", atMs: 1000, outcome: "loaded" }, [{ kind: "press", atMs: 500 }]],
          [null, [{ kind: "press", atMs: 3500 }]],
        ],
      },
    );
  }, 120_000);
});
