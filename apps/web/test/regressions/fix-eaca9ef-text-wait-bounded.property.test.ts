import { createImageDocument, type NormalizedPoint } from "@edit-here/core";
import * as fc from "fast-check";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createCanvasDraftStore } from "../../src/editors/image/canvas-draft";

/**
 * Regression for eaca9ef: waiting for Inter is bounded at 3 seconds. A press with the text tool
 * takes effect when it is made; it never turns into a text box popping up whenever Inter
 * happens to finish, more than 3s after the press that asked for it.
 */

const MAX_WAIT_MS = 3000;

/** Canvas text metrics don't exist here; a fixed advance per character stands in for them. */
vi.mock("../../src/editors/image/render", () => ({
  measureAnnotationText: (text: string, fontSize: number) => text.length * fontSize * 0.6,
}));

/**
 * The page: a happy-dom window installed before React DOM loads. It has no layout, so every
 * element takes the stage's size and resize observers report it as soon as they observe.
 */
const page = new Window({ url: "https://edit.here/" });
const stage = { width: 0, height: 0 };
for (const name of [
  "window",
  "document",
  "navigator",
  "Node",
  "Element",
  "HTMLElement",
  "PointerEvent",
  "MutationObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
]) {
  const value: unknown = Reflect.get(page, name);
  const bound = typeof value === "function" && /^[a-z]/.test(name) ? value.bind(page) : value;
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: bound });
}
Object.defineProperty(globalThis, "ResizeObserver", {
  configurable: true,
  writable: true,
  value: class {
    readonly #callback: () => void;
    constructor(callback: () => void) {
      this.#callback = callback;
    }
    observe(): void {
      this.#callback();
    }
    unobserve(): void {}
    disconnect(): void {}
  },
});
Object.defineProperty(page.HTMLElement.prototype, "clientWidth", { get: () => stage.width });
Object.defineProperty(page.HTMLElement.prototype, "clientHeight", { get: () => stage.height });
Object.defineProperty(page.HTMLElement.prototype, "getBoundingClientRect", {
  value: () => new page.DOMRect(0, 0, stage.width, stage.height),
});
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

type Outcome = "loaded" | "failed";

/** A `document.fonts` whose Inter load settles only when the test says so. */
function installFonts(): { readonly settle: (outcome: Outcome) => void } {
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
    value: Object.assign(fonts, { check: () => status !== "loading", load: () => load }),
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
  };
}

/** Something that happens `afterMs` after the step before it. */
type Step =
  | { readonly kind: "press"; readonly afterMs: number; readonly at: NormalizedPoint }
  | { readonly kind: "settle"; readonly afterMs: number; readonly outcome: Outcome };

const unit = fc.double({ min: 0, max: 1, noNaN: true });
const gap = fc.integer({ min: 0, max: 2 * MAX_WAIT_MS });
const pressStep: fc.Arbitrary<Step> = fc.record({
  kind: fc.constant("press" as const),
  afterMs: gap,
  at: fc.record({ x: unit, y: unit }),
});
const settleStep: fc.Arbitrary<Step> = fc.record({
  kind: fc.constant("settle" as const),
  afterMs: gap,
  outcome: fc.constantFrom<Outcome>("loaded", "failed"),
});

const settleTicks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A primary-button press at a point in view space (0..1 over the stage). */
function pressAt(surface: Element, at: NormalizedPoint): void {
  surface.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 1,
      clientX: at.x * stage.width,
      clientY: at.y * stage.height,
    }),
  );
}

describe("fix eaca9ef: the wait for Inter never exceeds 3s", () => {
  afterAll(async () => {
    await page.happyDOM.close();
  });

  it("a text box appears only within 3s of a press, and a press after Inter settles opens one", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(pressStep, { maxLength: 3 }),
        settleStep,
        fc.array(pressStep, { minLength: 1, maxLength: 2 }),
        fc.record({
          width: fc.integer({ min: 200, max: 1600 }),
          height: fc.integer({ min: 200, max: 1600 }),
        }),
        async (before, settle, after, size) => {
          vi.resetModules();
          Object.assign(stage, size);
          const fonts = installFonts();
          const { createRoot } = await import("react-dom/client");
          const { AnnotationOverlay } = await import("../../src/editors/image/AnnotationOverlay");
          const source = { width: size.width, height: size.height };
          const base = createImageDocument(source);
          const container = document.createElement("div");
          document.body.append(container);
          const root = createRoot(container);
          try {
            await act(async () => {
              root.render(
                createElement(AnnotationOverlay, {
                  tool: "text",
                  source,
                  base,
                  shown: base,
                  draft: createCanvasDraftStore(),
                  onCommit: () => {},
                  onSelect: () => {},
                }),
              );
            });
            const surface = container.querySelector('[role="application"]');
            if (surface === null) throw new Error("the overlay rendered no press surface");
            let now = 0;
            let lastPressAt = Number.NEGATIVE_INFINITY;
            for (const step of [...before, settle, ...after]) {
              now += step.afterMs;
              const wasOpen = container.querySelector("textarea") !== null;
              await act(async () => {
                switch (step.kind) {
                  case "press":
                    lastPressAt = now;
                    pressAt(surface, step.at);
                    break;
                  case "settle":
                    fonts.settle(step.outcome);
                    break;
                  default: {
                    const _exhaustive: never = step;
                    return _exhaustive;
                  }
                }
                await settleTicks();
              });
              const opened = !wasOpen && container.querySelector("textarea") !== null;
              const waitedMs = opened ? now - lastPressAt : 0;
              expect(waitedMs).toBeLessThanOrEqual(MAX_WAIT_MS);
            }
            expect(container.querySelector("textarea")).not.toBeNull();
          } finally {
            await act(async () => root.unmount());
            container.remove();
          }
        },
      ),
      { numRuns: 25 },
    );
  });
});
