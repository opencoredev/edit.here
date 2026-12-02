import {
  ANNOTATION_SIZE_MAX,
  ANNOTATION_SIZE_MIN,
  annotationFontSize,
  createImageDocument,
  viewScale,
} from "@edit-here/core";
import * as fc from "fast-check";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { AnnotationOverlay } from "../../src/editors/image/AnnotationOverlay";
import { createCanvasDraftStore } from "../../src/editors/image/canvas-draft";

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
  const globals = populateGlobal(globalThis, window, {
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
  // happy-dom has no FontFaceSet; the image editor's font tracking listens on it at load.
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      ready: Promise.resolve(),
      check: () => true,
      load: () => Promise.resolve([]),
      forEach: () => {},
    }),
  });
  return {
    /** Closes the page and puts back the globals it replaced. */
    async close(): Promise<void> {
      await window.happyDOM.close();
      for (const key of globals.keys) Reflect.deleteProperty(globalThis, key);
      for (const [key, descriptor] of globals.originals) {
        Object.defineProperty(globalThis, key, descriptor);
      }
    },
  };
});

/** iOS Safari zooms the page into a focused field whose computed font size is under this. */
const IOS_NO_ZOOM_FONT_PX = 16;

let surfaceWidth = 0;

class ImmediateResizeObserver {
  readonly #callback: () => void;
  constructor(callback: () => void) {
    this.#callback = callback;
  }
  observe(): void {
    this.#callback();
  }
  unobserve(): void {}
  disconnect(): void {}
}

/** A 2D context that only measures text, which is all the overlay asks of a canvas. */
class MeasuringCanvas {
  getContext() {
    return {
      font: "",
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "high",
      textBaseline: "alphabetic",
      measureText(text: string) {
        const size = Number.parseFloat(this.font.replace(/^\D*/, "")) || 10;
        return { width: text.length * size * 0.56 };
      },
    };
  }
}

beforeAll(async () => {
  // Let the stubbed font load settle, since text boxes open only once the text font has.
  await new Promise((resolve) => setTimeout(resolve, 0));
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", ImmediateResizeObserver);
  vi.stubGlobal("OffscreenCanvas", MeasuringCanvas);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => surfaceWidth);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => surfaceWidth);
});

afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await dom.close();
});

/** Opens a new text box with the Text tool and reads the field's font size and on-screen scale. */
function openTextField(args: {
  readonly source: { readonly width: number; readonly height: number };
  readonly size: number;
}): { readonly fontPx: number; readonly scale: number } {
  const base = {
    ...createImageDocument(args.source),
    tool: "text" as const,
    annotationStyle: { color: "#ff3b30", size: args.size },
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    act(() => {
      root.render(
        createElement(AnnotationOverlay, {
          tool: "text",
          source: args.source,
          base,
          shown: base,
          draft: createCanvasDraftStore(),
          onCommit: () => {},
          onSelect: () => {},
        }),
      );
    });
    const surface = container.querySelector('[role="application"]');
    if (surface === null) throw new Error("the overlay rendered no drawing surface");
    act(() => {
      surface.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1 }),
      );
    });
    const field = container.querySelector("textarea");
    if (field === null) throw new Error("pressing with the Text tool opened no text field");
    const scaleMatch = /scale\(([^)]+)\)/.exec(field.style.transform);
    return {
      fontPx: Number.parseFloat(getComputedStyle(field).fontSize),
      scale: scaleMatch?.[1] === undefined ? 1 : Number.parseFloat(scaleMatch[1]),
    };
  } finally {
    act(() => root.unmount());
    container.remove();
  }
}

describe("fix 484d518: the text annotation field never makes iOS Safari zoom the page", () => {
  it("lays the field out at 16px or more and shows it at the text's size on the canvas", () => {
    fc.assert(
      fc.property(
        fc.record({
          width: fc.integer({ min: 64, max: 6000 }),
          height: fc.integer({ min: 64, max: 6000 }),
        }),
        fc.double({ min: ANNOTATION_SIZE_MIN, max: ANNOTATION_SIZE_MAX, noNaN: true }),
        fc.integer({ min: 240, max: 1600 }),
        (source, size, viewWidth) => {
          surfaceWidth = viewWidth;
          const base = createImageDocument(source);
          const onCanvas = annotationFontSize(
            { size },
            source,
            viewScale({ source, geometry: base, viewWidth }),
          );
          const field = openTextField({ source, size });
          expect(field.fontPx).toBeGreaterThanOrEqual(IOS_NO_ZOOM_FONT_PX);
          expect(field.fontPx * field.scale).toBeCloseTo(onCanvas, 6);
        },
      ),
      { numRuns: 60 },
    );
  });
});
