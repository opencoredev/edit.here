import { createImageDocument, type ImageAnnotation, type NormalizedPoint } from "@edit-here/core";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Regression for 0b97c22: an export draws its text in Inter, so exporting an image that holds
 * text waits for Inter to load (or fail to) before it renders. An image without text has
 * nothing to measure and exports without waiting.
 */

const pageExport = vi.fn<() => Promise<Blob>>(
  async () => new Blob(["page"], { type: "image/png" }),
);

vi.mock("../../src/editors/image/render", () => ({ exportImageBlob: pageExport }));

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
  vi.stubGlobal("document", {
    fonts: Object.assign(fonts, {
      check: () => status !== "loading",
      load: () => load,
    }),
  });
  return {
    settle(outcome) {
      if (status !== "loading") return;
      status = outcome;
      if (outcome === "loaded") finish?.resolve([{ family: "Sidebar Inter" }]);
      else finish?.reject(new Error("NetworkError: Inter failed to load"));
    },
  };
}

const unit = fc.double({ min: 0, max: 1, noNaN: true });
const point: fc.Arbitrary<NormalizedPoint> = fc.record({ x: unit, y: unit });
const style = { color: fc.constantFrom("#ff3b30", "#ffffff", "#0a84ff"), size: unit };

const annotation: fc.Arbitrary<ImageAnnotation> = fc.oneof(
  fc.record({
    kind: fc.constantFrom("pen" as const, "highlighter" as const),
    id: fc.uuid(),
    ...style,
    points: fc.array(point, { minLength: 1, maxLength: 4 }),
  }),
  fc.record({
    kind: fc.constant("arrow" as const),
    id: fc.uuid(),
    ...style,
    from: point,
    to: point,
  }),
  fc.record({
    kind: fc.constant("rectangle" as const),
    id: fc.uuid(),
    ...style,
    rect: fc.record({ x: unit, y: unit, width: unit, height: unit }),
  }),
  fc.record({
    kind: fc.constant("text" as const),
    id: fc.uuid(),
    ...style,
    at: point,
    text: fc.string({ minLength: 1, maxLength: 12 }),
  }),
);

/** Lets every queued promise reaction and timer of the export run. */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("fix 0b97c22: image export waits for Inter only when it draws text", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("never renders text before Inter settles, and never waits when there is no text", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(annotation, { maxLength: 5 }),
        fc.constantFrom<Outcome>("loaded", "failed"),
        fc.record({
          width: fc.integer({ min: 1, max: 4000 }),
          height: fc.integer({ min: 1, max: 4000 }),
        }),
        async (annotations, outcome, sourceSize) => {
          vi.resetModules();
          pageExport.mockClear();
          const fonts = installFonts();
          const { exportImage } = await import("../../src/editors/image/export-client");
          const exporting = exportImage({
            source: {
              kind: "bitmap",
              bitmap: { width: sourceSize.width, height: sourceSize.height, close: () => {} },
            },
            sourceSize,
            state: { ...createImageDocument(sourceSize), annotations },
            layers: new Map(),
            format: "image/png",
          });
          try {
            await flush();
            const hasText = annotations.some((item) => item.kind === "text");
            expect(pageExport).toHaveBeenCalledTimes(hasText ? 0 : 1);
            fonts.settle(outcome);
            const blob = await exporting;
            expect(blob.size).toBeGreaterThan(0);
            expect(pageExport).toHaveBeenCalledTimes(1);
          } finally {
            fonts.settle(outcome);
            await exporting.catch(() => {});
            vi.unstubAllGlobals();
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});
