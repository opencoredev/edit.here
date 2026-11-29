import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import * as fc from "fast-check";
import { createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { EditorCommonProps } from "../../src/editors/types";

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
    copy: { lands: true, delayMs: 0 },
    /** The latest copy the stand-in editor started, so a run can wait for it to settle. */
    lastCopy: null as Promise<void> | null,
    mounted: false,
  };
});

/**
 * The image editor draws with canvas and writes to the clipboard, which happy-dom lacks. This
 * stand-in makes Copy the header's main action, and its copy lands or fails as the run says.
 */
vi.mock("../../src/editors/image/ImageEditor", () => ({
  ImageEditor: ({ onRegisterActions }: EditorCommonProps) => {
    useEffect(() => {
      stage.mounted = true;
      onRegisterActions({
        primaryAction: "copy",
        copyLabel: COPY_LABEL,
        copy: () => {
          const { lands, delayMs } = stage.copy;
          const copy = new Promise<void>((resolve, reject) =>
            setTimeout(
              () => (lands ? resolve() : reject(new Error("The clipboard refused the image."))),
              delayMs,
            ),
          );
          stage.lastCopy = copy;
          return copy;
        },
        exportLabel: "Export PNG",
        exportFile: async () => ({ fileName: "photo-edited.png", format: "image/png", note: null }),
      });
    }, [onRegisterActions]);
    return null;
  },
}));

const COPY_LABEL = "Copy picture";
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
      if (!stage.mounted) throw new Error("the image editor has not opened");
    },
    { timeout: 20_000, interval: 5 },
  );
}, 30_000);

afterAll(() => {
  root.unmount();
  vi.unstubAllGlobals();
});

/** Toasts on screen: the shell's single live region holds one status or alert at a time. */
const toasts = (): Element[] => [...document.querySelectorAll("[aria-live] [role]")];

/** Opens the header's More menu and returns its item for the editor's Copy action. */
async function moreMenuCopyItem(label: string): Promise<HTMLElement> {
  const more = document.querySelector('button[aria-label="More"]');
  if (!(more instanceof HTMLElement)) throw new Error("the header has no More menu");
  const item = (): HTMLElement | undefined =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (el) => el.textContent?.includes(label) === true,
    );
  await vi.waitFor(
    () => {
      if (item() === undefined) {
        more.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
        more.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
        more.click();
      }
      expect(item()).toBeDefined();
    },
    { timeout: 5_000, interval: 20 },
  );
  const found = item();
  if (found === undefined) throw new Error("the More menu has no Copy item");
  return found;
}

/** The copy the menu item started, if it started one. */
const startedCopy = (): Promise<void> | null => stage.lastCopy;

/** Lets React render what a settled promise scheduled. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * One copy from the More menu: whether it lands, and how long the clipboard takes to say so.
 * Each run opens the themed menu, which is slow to render in happy-dom, so runs are few and lean
 * toward copies that land.
 */
const menuCopies = fc.record({
  lands: fc.oneof(
    { weight: 3, arbitrary: fc.constant(true) },
    { weight: 1, arbitrary: fc.constant(false) },
  ),
  delayMs: fc.integer({ min: 0, max: 30 }),
});

describe("fix 671ce60: Copy from the More menu says whether it copied", () => {
  it("shows a status toast once a menu copy lands, and none for one that fails", async () => {
    await fc.assert(
      fc.asyncProperty(menuCopies, async (copy) => {
        stage.copy = copy;
        stage.lastCopy = null;
        const item = await moreMenuCopyItem(COPY_LABEL);
        const before = new Set(toasts());
        item.click();
        const started = startedCopy();
        expect(started).not.toBeNull();
        const landed = await started?.then(
          () => true,
          () => false,
        );
        expect(landed).toBe(copy.lands);
        await settle();
        const shown = toasts().filter((toast) => !before.has(toast));
        expect(shown.map((toast) => toast.getAttribute("role"))).toEqual(
          copy.lands ? ["status"] : [],
        );
      }),
      { numRuns: 4 },
    );
  }, 60_000);
});
