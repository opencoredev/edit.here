import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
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
  return { animate, window, populated, mounted: 0, blobWrites: 0 };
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

const NOTICE = "This browser won't keep your work here, so a reload closes it. Export to keep it.";
const PNG_HEADER = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1,
  0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89,
]);

function holdsBlob(value: unknown, depth = 0): boolean {
  if (value instanceof Blob) return true;
  if (depth > 3 || typeof value !== "object" || value === null) return false;
  return Object.values(value).some((child) => holdsBlob(child, depth + 1));
}

/** Whether this run's IndexedDB keeps Blobs, or refuses them as Safari Private Browsing does. */
let refusesBlobs = false;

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
  // IndexedDB opens either way; under Private Browsing every write holding a Blob or File fails.
  for (const method of ["put", "add"] as const) {
    const write = IDBObjectStore.prototype[method];
    replace(
      IDBObjectStore.prototype,
      method,
      function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
        if (holdsBlob(value)) {
          stage.blobWrites += 1;
          if (refusesBlobs) throw new DOMException("Blobs are not supported", "UnknownError");
        }
        return write.call(this, value, key);
      },
    );
  }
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

/** Lets IndexedDB and React finish what an open started (each step is a task or two). */
async function settle(): Promise<void> {
  for (let i = 0; i < 100; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Opens an image the way the file picker does, and waits until the shell tried to save it. */
async function openImage(name: string): Promise<void> {
  const input = document.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error("the shell has no file input");
  const mounted = stage.mounted;
  const writes = stage.blobWrites;
  const file = new File([PNG_HEADER], name, { type: "image/png" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await vi.waitFor(
    () => {
      expect(stage.mounted).toBeGreaterThan(mounted);
      expect(stage.blobWrites).toBeGreaterThan(writes);
    },
    { timeout: 10_000, interval: 5 },
  );
  await settle();
}

/**
 * One visit: a fresh page (new modules, storage and database) opening `names` in turn. Returns the
 * text of every toast it showed, in order, however long each stayed.
 */
async function visit(names: readonly string[]): Promise<readonly string[]> {
  vi.resetModules();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  localStorage.clear();
  sessionStorage.clear();
  const shown: string[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof Element && node.matches("[aria-live] [role]")) {
          shown.push(node.textContent ?? "");
        }
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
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
    for (const name of names) await openImage(name);
    return shown;
  } finally {
    root.unmount();
    observer.disconnect();
    document.body.replaceChildren();
    // The page's IndexedDB stays until the next visit stubs its own: work the page started (a
    // storage probe) may still be finishing on it.
  }
}

describe("fix 22f0705: Private Browsing users learn once that their work won't be kept", () => {
  it("shows the storage notice exactly once a visit when IndexedDB refuses Blobs, and never when it keeps them", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.array(fc.constantFrom("photo.png", "screenshot.png", "scan.png"), {
          minLength: 1,
          maxLength: 3,
        }),
        async (refuses, names) => {
          refusesBlobs = refuses;
          expect(await visit(names)).toEqual(refuses ? [NOTICE] : []);
        },
      ),
      // A refusing IndexedDB is the case the old shell got wrong; every run checks it.
      { numRuns: 10, examples: [[true, ["photo.png"]]] },
    );
  }, 120_000);
});
