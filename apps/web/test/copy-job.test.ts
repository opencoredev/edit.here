import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { CLIPBOARD_REFUSED } from "@edit-here/core";
import type { EditorCommonProps } from "../src/editors/types";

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
    /** The files whose stand-in editor is mounted. */
    open: new Set<string>(),
    /** Copies the editor started, each settled by the test. */
    copies: [] as Copy[],
    /** "Download PNG" jobs the toast started, each settled by the test. */
    downloads: [] as { readonly signal: AbortSignal; readonly finish: () => void }[],
  };
});

/** A copy the stand-in editor started: what the shell gave it, and how to settle it. */
type Copy = {
  readonly signal: AbortSignal;
  readonly handOff: () => void;
  readonly land: () => void;
  /** Fails the copy the way the clipboard refusing it does: an error toast offering a download. */
  readonly refuse: () => void;
};

/**
 * The image editor draws with canvas and writes to the clipboard, which happy-dom lacks. This
 * stand-in makes Copy the header's main action and hands each copy to the test, which plays the
 * clipboard: it hands the PNG over, lands it, or refuses it.
 */
vi.mock("../src/editors/image/ImageEditor", () => ({
  ImageEditor: ({ file, onRegisterActions, onStatus }: EditorCommonProps) => {
    useEffect(() => {
      stage.open.add(file.name);
      return () => {
        stage.open.delete(file.name);
      };
    }, [file]);
    useEffect(() => {
      onRegisterActions({
        primaryAction: "copy",
        copyLabel: COPY_LABEL,
        copy: (signal, handOff) =>
          new Promise<void>((resolve, reject) => {
            stage.copies.push({
              signal,
              handOff,
              land: resolve,
              refuse: () => {
                onStatus(CLIPBOARD_REFUSED, "error", {
                  label: "Download PNG",
                  run: (jobSignal) =>
                    new Promise<void>((finish) => {
                      stage.downloads.push({ signal: jobSignal, finish });
                    }),
                });
                reject(new Error("The clipboard refused the image."));
              },
            });
          }),
        exportLabel: "Export PNG",
        exportFile: async () => ({ fileName: "photo-edited.png", format: "image/png", note: null }),
      });
    }, [onRegisterActions, onStatus]);
    return null;
  },
}));

const COPY_LABEL = "Copy picture";
const PNG_HEADER = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1,
  0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89,
]);

/** Opens `name` the way the file picker opens one. */
function pick(name: string): void {
  const input = document.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error("the shell has no file input");
  const file = new File([PNG_HEADER], name, { type: "image/png" });
  Object.defineProperty(input, "files", { configurable: true, value: [file] });
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function pressEscape(): void {
  document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
}

/** Starts a copy from the header and returns it once the editor has it. */
async function startCopy(): Promise<Copy> {
  button(COPY_LABEL).click();
  await settle();
  const [copy] = stage.copies;
  if (copy === undefined) throw new Error("the copy did not start");
  return copy;
}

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
  stage.open.clear();
  stage.copies = [];
  stage.downloads = [];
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
    const { App } = await import("../src/App");
    root.render(createElement(App));
    await vi.waitFor(
      () => {
        if (document.querySelector('input[type="file"]') === null) throw new Error("still booting");
      },
      { timeout: 20_000, interval: 5 },
    );
    pick("photo.png");
    await vi.waitFor(
      () => {
        if (!stage.open.has("photo.png")) throw new Error("the image editor has not opened");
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

describe("a copy whose PNG went to the clipboard", () => {
  it("lands before Close closes its file", async () => {
    await withOpenImage(async () => {
      const copy = await startCopy();
      copy.handOff();
      await settle();
      button("Close file").click();
      await settle();
      expect(copy.signal.aborted).toBe(false);
      expect([...stage.open]).toEqual(["photo.png"]);
      copy.land();
      await settle();
      expect([...stage.open]).toEqual([]);
      expect(document.querySelector('input[type="file"]')).not.toBeNull();
    });
  }, 60_000);

  it("lands before another file replaces its file", async () => {
    await withOpenImage(async () => {
      const copy = await startCopy();
      copy.handOff();
      await settle();
      pick("second.png");
      await settle();
      expect(copy.signal.aborted).toBe(false);
      expect([...stage.open]).toEqual(["photo.png"]);
      copy.land();
      await vi.waitFor(
        () => {
          if (!stage.open.has("second.png")) throw new Error("second.png has not opened");
        },
        { timeout: 20_000, interval: 5 },
      );
      expect(stage.open.has("photo.png")).toBe(false);
      expect(document.querySelector('button[aria-label="Copied"]')).toBeNull();
    });
  }, 60_000);

  it("lets Close go ahead when the clipboard never reports", async () => {
    await withOpenImage(async () => {
      const copy = await startCopy();
      copy.handOff();
      await settle();
      button("Close file").click();
      await settle();
      expect([...stage.open]).toEqual(["photo.png"]);
      await vi.waitFor(
        () => {
          if (stage.open.size > 0) throw new Error("the file is still open");
        },
        { timeout: 5_000, interval: 20 },
      );
      expect(document.querySelector('input[type="file"]')).not.toBeNull();
    });
  }, 60_000);

  it("is still cancelled by Close before the hand-off", async () => {
    await withOpenImage(async () => {
      const copy = await startCopy();
      button("Close file").click();
      await settle();
      expect(copy.signal.aborted).toBe(true);
      expect([...stage.open]).toEqual([]);
    });
  }, 60_000);
});

/** The toast's Download PNG, unless the toast is leaving (it stays a moment, inert, as it exits). */
function offer(): HTMLButtonElement | undefined {
  return [...document.querySelectorAll("button")].find(
    (el) => el.textContent?.trim() === "Download PNG" && el.closest("[inert]") === null,
  );
}

/** Refuses a copy and presses the toast's Download PNG; returns the job it started. */
async function startDownload(): Promise<(typeof stage.downloads)[number]> {
  const copy = await startCopy();
  copy.refuse();
  await settle();
  const action = [...document.querySelectorAll("button")].find(
    (el) => el.textContent?.trim() === "Download PNG",
  );
  if (action === undefined) throw new Error("the error toast offers no Download PNG");
  action.click();
  await settle();
  const [download] = stage.downloads;
  if (download === undefined) throw new Error("Download PNG did not start");
  return download;
}

describe('"Download PNG" on the clipboard error toast', () => {
  it("runs as a job that Escape cancels, after which copying works again", async () => {
    await withOpenImage(async () => {
      const download = await startDownload();
      expect(download.signal).toBeInstanceOf(AbortSignal);
      expect(download.signal.aborted).toBe(false);
      pressEscape();
      await settle();
      expect(download.signal.aborted).toBe(true);
      download.finish();
      await settle();
      stage.copies = [];
      await startCopy();
      expect(stage.copies).toHaveLength(1);
    });
  }, 60_000);

  it("is cancelled when its file closes", async () => {
    await withOpenImage(async () => {
      const download = await startDownload();
      button("Close file").click();
      await settle();
      expect(download.signal.aborted).toBe(true);
      expect([...stage.open]).toEqual([]);
    });
  }, 60_000);

  it("keeps its toast while another copy runs, and starts once that copy lands", async () => {
    await withOpenImage(async () => {
      const refused = await startCopy();
      refused.refuse();
      await settle();
      stage.copies = [];
      const running = await startCopy();
      offer()?.click();
      await settle();
      expect(stage.downloads).toEqual([]);
      expect(offer()).toBeDefined();
      running.land();
      await settle();
      offer()?.click();
      await settle();
      expect(stage.downloads).toHaveLength(1);
    });
  }, 60_000);

  it("ends the job when it finishes, so the next copy starts", async () => {
    await withOpenImage(async () => {
      const download = await startDownload();
      download.finish();
      await settle();
      expect(download.signal.aborted).toBe(false);
      stage.copies = [];
      await startCopy();
      expect(stage.copies).toHaveLength(1);
    });
  }, 60_000);
});
