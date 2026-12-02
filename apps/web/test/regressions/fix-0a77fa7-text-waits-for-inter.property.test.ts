import { createImageDocument, type ImageAnnotation, type NormalizedPoint } from "@edit-here/core";
import * as fc from "fast-check";
import { act, createElement } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createCanvasDraftStore } from "../../src/editors/image/canvas-draft";

/**
 * Regression for 0a77fa7: a text box is measured in Inter, so the image editor places a new
 * text box, or opens an existing one for editing, only once Inter has settled (loaded or
 * failed). Before that a press with the text tool opens nothing, on empty space or on a box.
 * After it, both kinds of press open one.
 */

/**
 * The page: happy-dom installed before React DOM loads. It has no layout, so every element
 * takes the stage's size and resize observers report it as soon as they observe.
 */
const stage = await vi.hoisted(async () => {
  // happy-dom, set up from this package rather than by a `@vitest-environment` comment, which
  // resolves it from vitest's own install and so needs it in that commit's lockfile.
  const [{ GlobalWindow }, { populateGlobal }] = await Promise.all([
    import("happy-dom"),
    import("vitest/runtime"),
  ]);
  const size = { width: 0, height: 0 };
  const selfDescriptors = (["window", "self", "top", "parent"] as const).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  const unpatches: (() => void)[] = [];
  const patch = (target: object, key: PropertyKey, descriptor: PropertyDescriptor): void => {
    const previous = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, ...descriptor });
    unpatches.push(() => {
      if (previous === undefined) Reflect.deleteProperty(target, key);
      else Object.defineProperty(target, key, previous);
    });
  };
  const window = new GlobalWindow({
    url: "https://edit.here/",
    console: globalThis.console,
    settings: { disableErrorCapturing: true },
  });
  const { keys, originals } = populateGlobal(globalThis, window, { bindFunctions: true });
  patch(globalThis, "ResizeObserver", {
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
  patch(globalThis, "IS_REACT_ACT_ENVIRONMENT", { writable: true, value: true });
  patch(HTMLElement.prototype, "clientWidth", { get: () => size.width });
  patch(HTMLElement.prototype, "clientHeight", { get: () => size.height });
  patch(HTMLElement.prototype, "getBoundingClientRect", {
    value: () => new DOMRect(0, 0, size.width, size.height),
  });
  const teardown = async (): Promise<void> => {
    await window.happyDOM.close();
    for (const unpatch of unpatches.toReversed()) unpatch();
    for (const key of keys) Reflect.deleteProperty(globalThis, key);
    for (const [key, descriptor] of originals) Object.defineProperty(globalThis, key, descriptor);
    for (const [key, descriptor] of selfDescriptors) {
      if (descriptor === undefined) Reflect.deleteProperty(globalThis, key);
      else Object.defineProperty(globalThis, key, descriptor);
    }
  };
  return { size, teardown };
});

/** Canvas text metrics don't exist here; a fixed advance per character stands in for them. */
vi.mock("../../src/editors/image/render", () => ({
  measureAnnotationText: (text: string, fontSize: number) => text.length * fontSize * 0.6,
}));

type Outcome = "loaded" | "failed";

/** A document.fonts whose Inter load settles only when the test says so, and its restore. */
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
    restore() {
      if (previous === undefined) Reflect.deleteProperty(document, "fonts");
      else Object.defineProperty(document, "fonts", previous);
    },
  };
}

/** A press with the text tool: on empty space, which places a new box, or on the existing box. */
type Press = { readonly kind: "new"; readonly at: NormalizedPoint } | { readonly kind: "existing" };

// The existing box sits in the top-left of the image and new boxes go in the bottom-right, so
// a press for a new box never lands on the existing one.
const existingSpot = fc.double({ min: 0.08, max: 0.25, noNaN: true });
const emptySpot = fc.double({ min: 0.65, max: 0.95, noNaN: true });
const newPress = fc.record({
  kind: fc.constant("new" as const),
  at: fc.record({ x: emptySpot, y: emptySpot }),
});
const existingPress = fc.constant({ kind: "existing" as const });
const press: fc.Arbitrary<Press> = fc.oneof(newPress, existingPress);

const settleTicks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** A primary-button press at a point in view space (0..1 over the stage). */
function pressAt(surface: Element, at: NormalizedPoint): void {
  surface.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 1,
      clientX: at.x * stage.size.width,
      clientY: at.y * stage.size.height,
    }),
  );
}

describe("fix 0a77fa7: image text is placed and edited only once Inter has settled", () => {
  afterAll(async () => {
    await stage.teardown();
  });

  it("opens no box for either kind of press before Inter settles, and both kinds after", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc
          .array(press, { minLength: 2, maxLength: 5 })
          .filter(
            (presses) =>
              presses.some((p) => p.kind === "new") && presses.some((p) => p.kind === "existing"),
          ),
        fc.constantFrom<Outcome>("loaded", "failed"),
        fc
          .tuple(newPress, existingPress)
          .chain(([placed, edited]) =>
            fc.constantFrom<readonly Press[]>([placed, edited], [edited, placed]),
          ),
        fc.record({ x: existingSpot, y: existingSpot }),
        fc.string({ minLength: 1, maxLength: 8 }).filter((text) => text.trim() === text),
        fc.record({
          width: fc.integer({ min: 400, max: 1600 }),
          height: fc.integer({ min: 400, max: 1600 }),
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
          Object.assign(stage.size, size);
          const fonts = installFonts();
          const { createRoot } = await import("react-dom/client");
          const { AnnotationOverlay } = await import("../../src/editors/image/AnnotationOverlay");
          const source = { width: size.width, height: size.height };
          const base = { ...createImageDocument(source), annotations: [existing] };
          const container = document.createElement("div");
          document.body.append(container);
          const root = createRoot(container);
          const textBox = () => container.querySelector("textarea")?.value ?? null;
          const pointOf = (target: Press) => (target.kind === "existing" ? textAt : target.at);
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
            for (const target of before) {
              await act(async () => {
                pressAt(surface, pointOf(target));
                await settleTicks();
              });
              expect({ press: target.kind, textBox: textBox() }).toEqual({
                press: target.kind,
                textBox: null,
              });
            }
            await act(async () => {
              fonts.settle(outcome);
              await settleTicks();
            });
            expect({ on: "Inter " + outcome, textBox: textBox() }).toEqual({
              on: "Inter " + outcome,
              textBox: null,
            });
            for (const target of after) {
              await act(async () => {
                pressAt(surface, pointOf(target));
                await settleTicks();
              });
              expect({ press: target.kind, textBox: textBox() }).toEqual({
                press: target.kind,
                textBox: target.kind === "existing" ? text : "",
              });
              await act(async () => {
                container.querySelector("textarea")?.dispatchEvent(
                  new KeyboardEvent("keydown", {
                    key: "Escape",
                    bubbles: true,
                    cancelable: true,
                  }),
                );
                await settleTicks();
              });
              expect(textBox()).toBeNull();
            }
          } finally {
            await act(async () => root.unmount());
            container.remove();
            fonts.restore();
          }
        },
      ),
      { numRuns: 50 },
    );
  });
});
