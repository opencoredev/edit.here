import { createImageDocument } from "@edit-here/core";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import * as fc from "fast-check";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createCanvasDraftStore } from "../../src/editors/image/canvas-draft";
import type { EditorCommonProps } from "../../src/editors/types";

/**
 * Regression for e2b9a41: the image editor measures and draws text in Inter, so once a visitor
 * opens an image, no press anywhere on it puts text there until Inter has loaded (or failed to,
 * when the fallback face is all there is). Text placed earlier would be measured in a fallback
 * face. Once Inter has settled, the text tool places a box where it presses.
 *
 * Each run boots the shell afresh, since its editor chunk and the font state load once per page,
 * so runs are few.
 */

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

describe("fix e2b9a41: an opened image takes text only once Inter has settled", () => {
  afterAll(async () => {
    // Let React finish what the last unmount queued before the window goes away.
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    await stage.teardown();
  });

  it("places no text while Inter loads, and places it on a press after", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 5000 }), { minLength: 1, maxLength: 3 }),
        fc.integer({ min: 0, max: 5000 }),
        fc.constantFrom<Outcome>("loaded", "failed"),
        async (pressGapsMs, settleGapMs, outcome) => {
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
            if (!(input instanceof HTMLInputElement))
              throw new Error("the shell has no file input");
            const file = new File([PNG_HEADER], "photo.png", { type: "image/png" });
            Object.defineProperty(input, "files", { configurable: true, value: [file] });
            input.dispatchEvent(new Event("change", { bubbles: true }));
            if (!(await realUntil(editing, 10_000)))
              throw new Error("the shell never opened the image");
            // Where the shell opens the editor at once, it renders within a few page turns, and
            // React then shows it in place of the fallback within 300ms of real time.
            if (await turnsUntil(() => stage.renders.count > 0, 400)) {
              if (!(await realUntil(() => overlaySurface() !== null, 5_000)))
                throw new Error("the editor rendered but its surface never mounted");
            }
            for (const gapMs of pressGapsMs) {
              await vi.advanceTimersByTimeAsync(gapMs);
              await turnsUntil(() => false, 20);
              const pressedOn = press();
              await turnsUntil(() => false, 20);
              expect(`${pressedOn} press, loading: ${textBoxes()} boxes`).toBe(
                `${pressedOn} press, loading: 0 boxes`,
              );
            }
            await vi.advanceTimersByTimeAsync(settleGapMs);
            fonts.settle(outcome);
            if (!(await realUntil(() => overlaySurface() !== null, 5_000)))
              throw new Error("the editor never opened after Inter settled");
            await turnsUntil(() => false, 20);
            const pressedOn = press();
            await turnsUntil(() => textBoxes() > 0, 40);
            expect(`${pressedOn} press, ${outcome}: ${textBoxes()} boxes`).toBe(
              `surface press, ${outcome}: 1 boxes`,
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
        },
      ),
      // A run boots the whole shell, so a counterexample is reported as found, unshrunk. The
      // example presses twice while Inter loads, as the counterexample at the fix's parent did.
      { numRuns: 3, endOnFailure: true, examples: [[[3970, 355], 7, "loaded"]] },
    );
  }, 90_000);
});
