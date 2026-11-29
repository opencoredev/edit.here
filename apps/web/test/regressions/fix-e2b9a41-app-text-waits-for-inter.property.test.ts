import { createImageDocument } from "@edit-here/core";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import * as fc from "fast-check";
import { createElement } from "react";
import type { Root } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { createCanvasDraftStore } from "../../src/editors/image/canvas-draft";
import type { EditorCommonProps } from "../../src/editors/types";

/**
 * Each run boots the shell afresh, since its editor chunk and the font state load once per page,
 * so runs are few.
 *
 * Regression for e2b9a41: the image editor measures and draws text in Inter, so once a visitor
 * opens an image, no text can be put on it until Inter has loaded. Text placed earlier would be
 * measured in a fallback face. After Inter loads, the text tool places a box where it presses.
 */

const stage = await vi.hoisted(async () => {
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
  populateGlobal(globalThis, window, {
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
  Reflect.deleteProperty(Element.prototype, "animate");
  const overlay: {
    current: typeof import("../../src/editors/image/AnnotationOverlay").AnnotationOverlay | null;
  } = { current: null };
  return { overlay };
});

/**
 * The image editor decodes and draws with canvas, which happy-dom lacks. This stand-in hosts
 * the real annotation overlay with the text tool picked, as the editor's stage does.
 */
vi.mock("../../src/editors/image/ImageEditor", () => ({
  ImageEditor: (_props: EditorCommonProps) => {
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

/** A `document.fonts` with Inter still loading until the test says it has loaded. */
function installFonts(): { readonly finishLoading: () => void } {
  const fonts = new EventTarget();
  let loaded = false;
  let finish: ((faces: readonly unknown[]) => void) | null = null;
  const load = new Promise<readonly unknown[]>((resolve) => {
    finish = resolve;
  });
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: Object.assign(fonts, {
      ready: load,
      check: () => loaded,
      load: () => load,
      forEach: () => {},
    }),
  });
  return {
    finishLoading() {
      if (loaded) return;
      loaded = true;
      finish?.([{ family: "Sidebar Inter" }]);
      fonts.dispatchEvent(
        Object.assign(new Event("loadingdone"), { fontfaces: [{ family: '"Sidebar Inter"' }] }),
      );
    },
  };
}

const PNG_HEADER = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1,
  0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89,
]);

/** Lets the shell, the lazy editor chunk and React run what is queued, `ticks` timer turns. */
async function settle(ticks: number): Promise<void> {
  for (let i = 0; i < ticks; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

const overlaySurface = (): Element | null => document.querySelector('[role="application"]');

/**
 * A press with the primary button on the open image: on the editor's surface when it is up,
 * else on the shell's main area, where a visitor would be pressing while the editor opens.
 */
function press(): void {
  const target = overlaySurface() ?? document.querySelector("main");
  if (target === null) throw new Error("the shell has no main area");
  target.dispatchEvent(
    new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 1 }),
  );
}

const textBoxOpen = (): boolean => document.querySelector("main textarea") !== null;

describe("fix e2b9a41: an opened image takes text only once Inter has loaded", () => {
  it("places no text before Inter loads, and places it on a press after", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 6 }), { minLength: 1, maxLength: 3 }),
        fc.integer({ min: 0, max: 6 }),
        async (pressGaps, loadGap) => {
          vi.resetModules();
          vi.stubGlobal("indexedDB", new IDBFactory());
          vi.stubGlobal("IDBKeyRange", IDBKeyRange);
          const fonts = installFonts();
          const [{ App }, { AnnotationOverlay }, { createRoot }] = await Promise.all([
            import("../../src/App"),
            import("../../src/editors/image/AnnotationOverlay"),
            import("react-dom/client"),
          ]);
          stage.overlay.current = AnnotationOverlay;
          const container = document.createElement("div");
          document.body.append(container);
          const root: Root = createRoot(container);
          try {
            root.render(createElement(App));
            await vi.waitFor(
              () => expect(document.querySelector('input[type="file"]')).not.toBeNull(),
              { timeout: 20_000, interval: 5 },
            );
            const input = document.querySelector('input[type="file"]');
            if (!(input instanceof HTMLInputElement))
              throw new Error("the shell has no file input");
            const file = new File([PNG_HEADER], "photo.png", { type: "image/png" });
            Object.defineProperty(input, "files", { configurable: true, value: [file] });
            input.dispatchEvent(new Event("change", { bubbles: true }));
            await vi.waitFor(
              () => expect(document.querySelector('[data-state="editing"]')).not.toBeNull(),
              { timeout: 10_000, interval: 5 },
            );
            for (const gap of pressGaps) {
              await settle(gap);
              press();
              await settle(2);
              expect(textBoxOpen()).toBe(false);
            }
            await settle(loadGap);
            fonts.finishLoading();
            await settle(2);
            await vi.waitFor(() => expect(overlaySurface()).not.toBeNull(), {
              timeout: 5_000,
              interval: 5,
            });
            press();
            await settle(2);
            expect(textBoxOpen()).toBe(true);
          } finally {
            root.unmount();
            container.remove();
            vi.unstubAllGlobals();
          }
        },
      ),
      { numRuns: 3 },
    );
  }, 60_000);
});
