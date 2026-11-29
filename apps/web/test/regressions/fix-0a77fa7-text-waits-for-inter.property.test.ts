import { createImageDocument, type ImageAnnotation, type NormalizedPoint } from "@edit-here/core";
import * as fc from "fast-check";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createCanvasDraftStore } from "../../src/editors/image/canvas-draft";

/**
 * Regression for 0a77fa7: a text box is measured in Inter, so the image editor places a new
 * text box, or opens an existing one for editing, only once Inter has settled (loaded or
 * failed). Before that a press with the text tool opens nothing.
 */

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

type Press = { readonly kind: "new"; readonly at: NormalizedPoint } | { readonly kind: "existing" };

const unit = fc.double({ min: 0.05, max: 0.95, noNaN: true });
const point: fc.Arbitrary<NormalizedPoint> = fc.record({ x: unit, y: unit });
const press: fc.Arbitrary<Press> = fc.oneof(
  fc.record({ kind: fc.constant("new" as const), at: point }),
  fc.record({ kind: fc.constant("existing" as const) }),
);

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

describe("fix 0a77fa7: image text is placed and edited only once Inter has settled", () => {
  afterAll(async () => {
    await page.happyDOM.close();
  });

  it("opens no text box before Inter settles, and opens one on the first press after", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(press, { minLength: 1, maxLength: 4 }),
        fc.constantFrom<Outcome>("loaded", "failed"),
        fc.record({ kind: fc.constant("existing" as const) }),
        point,
        fc.string({ minLength: 1, maxLength: 10 }).filter((text) => text.trim() === text),
        fc.record({
          width: fc.integer({ min: 200, max: 1600 }),
          height: fc.integer({ min: 200, max: 1600 }),
        }),
        async (before, outcome, after, textAt, text, size) => {
          const existing: ImageAnnotation = {
            kind: "text",
            id: "existing-text",
            color: "#ffffff",
            size: 0.01,
            at: textAt,
            text,
          };
          vi.resetModules();
          Object.assign(stage, size);
          const fonts = installFonts();
          const { createRoot } = await import("react-dom/client");
          const { AnnotationOverlay } = await import("../../src/editors/image/AnnotationOverlay");
          const source = { width: size.width, height: size.height };
          const base = { ...createImageDocument(source), annotations: [existing] };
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
            const pointOf = (target: Press) => (target.kind === "existing" ? textAt : target.at);
            for (const target of before) {
              await act(async () => {
                pressAt(surface, pointOf(target));
                await settleTicks();
              });
              expect(container.querySelector("textarea")).toBeNull();
            }
            await act(async () => {
              fonts.settle(outcome);
              await settleTicks();
            });
            expect(container.querySelector("textarea")).toBeNull();
            await act(async () => {
              pressAt(surface, pointOf(after));
              await settleTicks();
            });
            expect(container.querySelector("textarea")?.value).toBe(text);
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
