import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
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
  return { mounted: 0, refusedBlobWrites: 0 };
});

/** The image editor decodes with canvas, which happy-dom lacks; this stand-in just opens. */
vi.mock("../../src/editors/image/ImageEditor", () => ({
  ImageEditor: ({ onRegisterActions }: EditorCommonProps) => {
    useEffect(() => {
      stage.mounted += 1;
      onRegisterActions({
        exportLabel: "Export PNG",
        exportFile: async () => ({ fileName: "photo-edited.png", format: "image/png", note: null }),
      });
    }, [onRegisterActions]);
    return null;
  },
}));

const PNG_HEADER = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1,
  0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89,
]);

function holdsBlob(value: unknown, depth = 0): boolean {
  if (value instanceof Blob) return true;
  if (depth > 3 || typeof value !== "object" || value === null) return false;
  return Object.values(value).some((child) => holdsBlob(child, depth + 1));
}

/** Toasts the page has shown, in order, however long each stayed. */
const shownToasts: string[] = [];
let root: Root;

beforeAll(async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  // Safari Private Browsing: IndexedDB opens, but every write holding a Blob or File fails.
  for (const method of ["put", "add"] as const) {
    const write = IDBObjectStore.prototype[method];
    IDBObjectStore.prototype[method] = function (this: IDBObjectStore, value, key) {
      if (holdsBlob(value)) {
        stage.refusedBlobWrites += 1;
        throw new DOMException("Blobs are not supported", "UnknownError");
      }
      return write.call(this, value, key);
    };
  }
  new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof Element && node.matches("[aria-live] [role]")) {
          shownToasts.push(node.textContent ?? "");
        }
      }
    }
  }).observe(document.body, { childList: true, subtree: true });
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
}, 30_000);

afterAll(() => {
  root.unmount();
  vi.unstubAllGlobals();
});

/** Opens an image the way the file picker does, and waits until the shell tried to save it. */
async function openImage(name: string): Promise<void> {
  const input = document.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error("the shell has no file input");
  const mounted = stage.mounted;
  const refused = stage.refusedBlobWrites;
  const file = new File([PNG_HEADER], name, { type: "image/png" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(
    () => {
      expect(stage.mounted).toBeGreaterThan(mounted);
      expect(stage.refusedBlobWrites).toBeGreaterThan(refused);
    },
    { timeout: 10_000, interval: 5 },
  );
}

/** Waits for any toast already on its way (the storage check is asynchronous). */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
}

describe("fix 22f0705: Private Browsing users learn once that their work won't be kept", () => {
  it("shows exactly one notice however many files this page opens, when IndexedDB refuses Blobs", async () => {
    // One page for every run, as one visit: files opened by earlier runs still count.
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom("photo.png", "screenshot.png", "scan.png"), {
          minLength: 1,
          maxLength: 2,
        }),
        async (names) => {
          for (const name of names) {
            await openImage(name);
            await settle();
          }
          expect(shownToasts).toHaveLength(1);
        },
      ),
      { numRuns: 4 },
    );
  }, 60_000);
});
