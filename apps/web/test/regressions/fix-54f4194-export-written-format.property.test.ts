import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import * as fc from "fast-check";
import { createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { EditorCommonProps } from "../../src/editors/types";
import { trackEvent } from "../../src/lib/analytics";

type ImageFormat = "image/png" | "image/jpeg" | "image/webp";

/** What the stand-in image editor offers and what its encoder really writes. */
type Scenario = {
  readonly options: readonly ImageFormat[];
  readonly selected: ImageFormat;
  readonly written: ImageFormat;
};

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
  // happy-dom has no FontFaceSet; the shell's font loading reads it.
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      ready: Promise.resolve(),
      check: () => true,
      load: () => Promise.resolve([]),
      forEach: () => {},
    }),
  });
  // Without WAAPI, Motion animates on its own frame loop; happy-dom's cancelled animations reject.
  Reflect.deleteProperty(Element.prototype, "animate");
  return {
    scenario: { options: ["image/png"], selected: "image/png", written: "image/png" } as {
      options: readonly ("image/png" | "image/jpeg" | "image/webp")[];
      selected: "image/png" | "image/jpeg" | "image/webp";
      written: "image/png" | "image/jpeg" | "image/webp";
    },
    /** Re-registers the stand-in editor's actions for the current scenario; set once it mounts. */
    publish: null as (() => void) | null,
    generation: 0,
  };
});

type Analytics = typeof import("../../src/lib/analytics");

vi.mock("../../src/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<Analytics>()),
  trackEvent: vi.fn<Analytics["trackEvent"]>(),
}));

/**
 * The image editor decodes and encodes with canvas, which happy-dom lacks. This stand-in offers
 * the scenario's formats and, like Safari asked for WebP, may write a different one.
 */
vi.mock("../../src/editors/image/ImageEditor", () => ({
  ImageEditor: ({ onRegisterActions }: EditorCommonProps) => {
    useEffect(() => {
      stage.publish = () => {
        const { options, selected, written } = stage.scenario;
        stage.generation += 1;
        onRegisterActions({
          exportLabel: exportLabel(stage.generation),
          exportFormats: {
            options: options.map((id) => ({ id, label: id.slice("image/".length).toUpperCase() })),
            selected,
            onSelect: () => {},
          },
          exportFile: async () => ({
            fileName: `photo-edited.${written.slice("image/".length)}`,
            format: written,
            note: null,
          }),
        });
      };
      stage.publish();
      return () => {
        stage.publish = null;
      };
    }, [onRegisterActions]);
    return null;
  },
}));

/** Each registration gets its own label, so the header shows when the shell has taken it. */
const exportLabel = (generation: number): string => `Export picture ${generation}`;
const REPORTED: Readonly<Record<ImageFormat, string>> = {
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/webp": "webp",
};
const PNG_HEADER = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1,
  0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89,
]);

let root: Root;

beforeAll(async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  const { App } = await import("../../src/App");
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  root.render(createElement(App));
  await vi.waitFor(
    () => {
      if (document.querySelector('input[type="file"]') === null) throw new Error("still booting");
    },
    { timeout: 20_000, interval: 5 },
  );
  const input = document.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error("the shell has no file input");
  // Opened the way the file picker opens one.
  const file = new File([PNG_HEADER], "photo.png", { type: "image/png" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(
    () => {
      if (stage.publish === null) throw new Error("the image editor has not opened");
    },
    { timeout: 20_000, interval: 5 },
  );
}, 30_000);

afterAll(() => {
  root.unmount();
  vi.unstubAllGlobals();
});

function exportButton(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll("button")].find(
    (b) => b.getAttribute("aria-label") === label || b.textContent?.trim() === label,
  );
}

/** Shows the scenario's editor actions and waits until the header offers them. */
async function showScenario(scenario: Scenario): Promise<HTMLButtonElement> {
  stage.scenario = scenario;
  const publish = stage.publish;
  if (publish === null) throw new Error("no image editor is open");
  publish();
  const label = exportLabel(stage.generation);
  await vi.waitFor(() => expect(exportButton(label)).toBeDefined(), {
    timeout: 5_000,
    interval: 5,
  });
  const button = exportButton(label);
  if (button === undefined) throw new Error("the header has no Export button");
  return button;
}

const scenarios: fc.Arbitrary<Scenario> = fc
  .subarray<ImageFormat>(["image/png", "image/jpeg", "image/webp"], { minLength: 1 })
  .chain((options) =>
    fc.record({
      options: fc.constant(options),
      selected: fc.constantFrom(...options),
      written: fc.constantFrom<ImageFormat>("image/png", "image/jpeg", "image/webp"),
    }),
  );

describe("fix 54f4194: export analytics count the format that was written", () => {
  it("reports export_completed with the format the editor wrote, not the one selected", async () => {
    await fc.assert(
      fc.asyncProperty(scenarios, async (scenario) => {
        const button = await showScenario(scenario);
        const events = vi.mocked(trackEvent);
        events.mockClear();
        button.click();
        await vi.waitFor(
          () => expect(events.mock.calls.some(([name]) => name === "export_completed")).toBe(true),
          { timeout: 5_000, interval: 5 },
        );
        const completed = events.mock.calls.filter(([name]) => name === "export_completed");
        expect(completed).toEqual([
          ["export_completed", { kind: "image", format: REPORTED[scenario.written] }],
        ]);
      }),
      { numRuns: 15 },
    );
  }, 30_000);
});
