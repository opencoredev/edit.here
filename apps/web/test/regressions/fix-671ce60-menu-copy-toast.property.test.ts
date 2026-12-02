import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import * as fc from "fast-check";
import { createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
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
  const populated = populateGlobal(globalThis, window, {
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
  const animate = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
  Reflect.deleteProperty(Element.prototype, "animate");
  return {
    animate,
    window,
    populated,
    mounted: false,
    /** Copies the editor started, each settled by the run through its resolve and reject. */
    copies: [] as { readonly resolve: () => void; readonly reject: (cause: Error) => void }[],
  };
});

/**
 * The image editor draws with canvas and writes to the clipboard, which happy-dom lacks. This
 * stand-in makes Copy the header's main action, and hands each copy's outcome to the run.
 */
vi.mock("../../src/editors/image/ImageEditor", () => ({
  ImageEditor: ({ onRegisterActions }: EditorCommonProps) => {
    useEffect(() => {
      stage.mounted = true;
      onRegisterActions({
        primaryAction: "copy",
        copyLabel: COPY_LABEL,
        copy: () =>
          new Promise<void>((resolve, reject) => {
            stage.copies.push({ resolve, reject });
          }),
        exportLabel: "Export PNG",
        exportFile: async () => ({ fileName: "photo-edited.png", format: "image/png", note: null }),
      });
    }, [onRegisterActions]);
    return null;
  },
}));

const COPY_LABEL = "Copy picture";
const COPIED_TOAST = { role: "status", text: "Copied to the clipboard." };
const PNG_HEADER = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1,
  0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89,
]);

/** Every property this file replaces, with what it held, so afterAll can put it back. */
const replaced: {
  readonly target: object;
  readonly key: PropertyKey;
  readonly was: PropertyDescriptor | undefined;
}[] = [];
function replace(target: object, key: PropertyKey, value: unknown): void {
  replaced.push({ target, key, was: Object.getOwnPropertyDescriptor(target, key) });
  Object.defineProperty(target, key, { configurable: true, writable: true, value });
}

beforeAll(() => {
  // happy-dom copies a style's every property on each set, so the theme provider's hundreds of
  // CSS variables take seconds per mount. Nothing here reads them; skip them.
  const setProperty = CSSStyleDeclaration.prototype.setProperty;
  replace(
    CSSStyleDeclaration.prototype,
    "setProperty",
    function (this: CSSStyleDeclaration, name: string, value: string | null, priority?: string) {
      if (!name.startsWith("--")) setProperty.call(this, name, value, priority);
    },
  );
});

afterAll(async () => {
  vi.unstubAllGlobals();
  for (const { target, key, was } of replaced.toReversed()) {
    if (was === undefined) Reflect.deleteProperty(target, key);
    else Object.defineProperty(target, key, was);
  }
  if (stage.animate !== undefined)
    Object.defineProperty(Element.prototype, "animate", stage.animate);
  await stage.window.happyDOM.abort();
  await stage.window.happyDOM.close();
  for (const key of stage.populated.keys) Reflect.deleteProperty(globalThis, key);
  for (const [key, descriptor] of stage.populated.originals) {
    Object.defineProperty(globalThis, key, descriptor);
  }
});

/** Lets React render and commit what a click or a settled promise scheduled. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

function button(label: string): HTMLElement {
  const found = document.querySelector('button[aria-label="' + label + '"]');
  if (!(found instanceof HTMLElement)) throw new Error("the header has no " + label + " button");
  return found;
}

type Toast = { readonly role: string | null; readonly text: string };

/**
 * A fresh page (new modules and database) with photo.png open in the stand-in editor. Runs `use` and
 * returns every toast the page showed meanwhile, in order.
 */
async function withOpenImage(use: () => Promise<void>): Promise<readonly Toast[]> {
  vi.resetModules();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  localStorage.clear();
  sessionStorage.clear();
  stage.mounted = false;
  stage.copies = [];
  const shown: Toast[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof Element && node.matches("[aria-live] [role]")) {
          shown.push({ role: node.getAttribute("role"), text: node.textContent ?? "" });
        }
      }
    }
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    const { App } = await import("../../src/App");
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
    await settle();
    observer.observe(document.body, { childList: true, subtree: true });
    await use();
    return shown;
  } finally {
    observer.disconnect();
    root.unmount();
    document.body.replaceChildren();
    // The page's IndexedDB stays until the next visit stubs its own: work the page started (a
    // storage probe) may still be finishing on it.
  }
}

/** Opens the header's More menu with one click and returns its item for the editor's Copy. */
async function moreMenuCopyItem(): Promise<HTMLElement> {
  button("More").click();
  await settle();
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (el) => el.textContent?.includes(COPY_LABEL) === true,
  );
  if (item === undefined) throw new Error("the More menu has no Copy item");
  return item;
}

describe("fix 671ce60: Copy from the More menu says whether it copied", () => {
  it('toasts "Copied to the clipboard." once a menu copy lands, and nothing when it fails or the header button copied', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("menu", "header button"),
        fc.boolean(),
        async (from, lands) => {
          let label: string | null = null;
          const shown = await withOpenImage(async () => {
            const header = button(COPY_LABEL);
            const copy = from === "menu" ? await moreMenuCopyItem() : header;
            copy.click();
            await settle();
            expect(stage.copies).toHaveLength(1);
            const [started] = stage.copies;
            if (lands) started?.resolve();
            else started?.reject(new Error("The clipboard refused the image."));
            await settle();
            label = header.getAttribute("aria-label");
          });
          // The header button says so itself; a menu item closes, so the shell toasts. A failed
          // copy is the editor's to report, so the shell adds nothing.
          expect(shown).toEqual(from === "menu" && lands ? [COPIED_TOAST] : []);
          // The header button reads "Copied" for a copy that landed, wherever it started.
          expect(label).toBe(lands ? "Copied" : COPY_LABEL);
        },
      ),
      // A landed menu copy is the case the old shell got wrong; every run checks it.
      { numRuns: 12, examples: [["menu", true]] },
    );
  }, 120_000);
});
