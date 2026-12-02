import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import * as fc from "fast-check";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { trackEvent } from "../../src/lib/analytics";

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
  // happy-dom has no FontFaceSet; the shell and the image editor read it.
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
  return { animate, window, populated, mounted: 0 };
});

type Analytics = typeof import("../../src/lib/analytics");

/** Storage support is not what this file checks, so the probe answers at once instead of outliving a page's IndexedDB. */
vi.mock("../../src/lib/blob-storage-probe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/lib/blob-storage-probe")>()),
  canStoreBlobs: async () => true,
}));

vi.mock("../../src/lib/analytics", async (importOriginal) => ({
  ...(await importOriginal<Analytics>()),
  trackEvent: vi.fn<Analytics["trackEvent"]>(),
}));

type Format = "image/png" | "image/jpeg" | "image/webp";
const CATALOG: readonly Format[] = ["image/png", "image/jpeg", "image/webp"];
/** How analytics names each format. */
const REPORTED: Readonly<Record<Format, string>> = {
  "image/png": "png",
  "image/jpeg": "jpeg",
  "image/webp": "webp",
};

/**
 * This browser's canvas, generated per run. `probe` is what a canvas says it encodes when asked for a
 * data URL; `writes` is what its encoders really return for each request. The two are drawn
 * separately: Safari's probe says no to WebP, and an encoder may still hand back PNG for a format
 * the probe said yes to.
 */
type Canvas = {
  readonly probe: Readonly<Record<Format, boolean>>;
  readonly writes: Readonly<Record<Format, Format>>;
};
let canvas: Canvas = {
  probe: { "image/png": true, "image/jpeg": true, "image/webp": true },
  writes: { "image/png": "image/png", "image/jpeg": "image/jpeg", "image/webp": "image/webp" },
};

const asFormat = (type: string | undefined): Format =>
  CATALOG.find((format) => format === type) ?? "image/png";
const written = (type: string | undefined): string => canvas.writes[asFormat(type)];

/** Encodes now, or, while the run holds the encoder, once it lets go. */
let held: Promise<void> | null = null;
/** Encodes waiting on the held encoder. */
let waiting = 0;
async function encoded(type: string): Promise<Blob> {
  if (held !== null) {
    waiting += 1;
    await held;
    waiting -= 1;
  }
  return new Blob([new Uint8Array([1])], { type });
}

/** A 2D context that draws nothing: the test reads only what the encoder returns. */
function blankContext(owner: object): object {
  const fields: Record<string | symbol, unknown> = {
    canvas: owner,
    font: "10px sans-serif",
    measureText: (text: string) => ({
      width: text.length * 5,
      actualBoundingBoxLeft: 0,
      actualBoundingBoxRight: text.length * 5,
      actualBoundingBoxAscent: 8,
      actualBoundingBoxDescent: 2,
    }),
    getImageData: (_x: number, _y: number, width: number, height: number) => ({
      width,
      height,
      data: new Uint8ClampedArray(Math.max(1, width * height * 4)),
    }),
    createImageData: (width: number, height: number) => ({
      width,
      height,
      data: new Uint8ClampedArray(Math.max(1, width * height * 4)),
    }),
    createLinearGradient: () => ({ addColorStop: () => {} }),
    createRadialGradient: () => ({ addColorStop: () => {} }),
    createPattern: () => ({ setTransform: () => {} }),
    getTransform: () => new DOMMatrix(),
    isPointInPath: () => false,
  };
  return new Proxy(fields, {
    get: (target, key) => (key in target ? target[key] : () => {}),
    set: (target, key, value) => {
      target[key] = value;
      return true;
    },
  });
}

class StubOffscreenCanvas {
  width: number;
  height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  getContext(): object {
    return blankContext(this);
  }
  convertToBlob(options?: { readonly type?: string }): Promise<Blob> {
    return encoded(written(options?.type));
  }
  transferToImageBitmap(): { width: number; height: number; close: () => void } {
    return { width: this.width, height: this.height, close: () => {} };
  }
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

const PNG_HEADER = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1,
  0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89,
]);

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
  replace(globalThis, "Worker", undefined);
  replace(globalThis, "OffscreenCanvas", StubOffscreenCanvas);
  replace(globalThis, "createImageBitmap", async () => ({
    width: 640,
    height: 480,
    close: () => {},
  }));
  replace(HTMLCanvasElement.prototype, "getContext", function (this: HTMLCanvasElement) {
    return blankContext(this);
  });
  replace(HTMLCanvasElement.prototype, "toDataURL", (type?: string) => {
    const format = asFormat(type);
    return "data:" + (canvas.probe[format] ? format : "image/png") + ";base64,";
  });
  replace(HTMLCanvasElement.prototype, "toBlob", (callback: BlobCallback, type?: string) => {
    void encoded(written(type)).then(callback);
  });
  replace(URL, "createObjectURL", () => "blob:test/export");
  replace(URL, "revokeObjectURL", () => {});
  replace(HTMLAnchorElement.prototype, "click", () => {});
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

/** The header's split Export button: the part that exports. */
function exportButton(): HTMLElement {
  const found = [...document.querySelectorAll<HTMLElement>("button[aria-label]")].find(
    (b) =>
      b.getAttribute("aria-label")?.startsWith("Export ") === true &&
      !b.hasAttribute("aria-haspopup"),
  );
  if (found === undefined) throw new Error("the header has no Export button");
  return found;
}

/** The menu trigger beside the Export button, whatever it is named. */
function chevron(): HTMLElement {
  const found = exportButton().parentElement?.querySelector<HTMLElement>('[aria-haspopup="menu"]');
  if (found === null || found === undefined) throw new Error("the Export button has no chevron");
  return found;
}

type Page = { readonly track: ReturnType<typeof vi.mocked<typeof trackEvent>> };

/**
 * A fresh page (new modules and database) with photo.png open in the real image editor, whose
 * canvas is this run's `canvas`. Runs `use` and closes the page.
 */
async function withOpenImage(use: (page: Page) => Promise<void>): Promise<void> {
  vi.resetModules();
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  localStorage.clear();
  sessionStorage.clear();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    const [{ App }, analytics] = await Promise.all([
      import("../../src/App"),
      import("../../src/lib/analytics"),
    ]);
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
    await vi.waitFor(() => chevron(), { timeout: 20_000, interval: 5 });
    await use({ track: vi.mocked(analytics.trackEvent) });
  } finally {
    held = null;
    waiting = 0;
    root.unmount();
    document.body.replaceChildren();
    // The page's IndexedDB stays until the next visit stubs its own: work the page started (a
    // storage probe) may still be finishing on it.
  }
}

/** Waits for the shell's success toast for an export. */
async function exported(): Promise<void> {
  await vi.waitFor(
    () => {
      const done = [...document.querySelectorAll("[aria-live] [role]")].some(
        (toast) => toast.textContent?.startsWith("Exported ") === true,
      );
      if (!done) throw new Error("the export has not finished");
    },
    { timeout: 10_000, interval: 5 },
  );
}

/** The chevron's name while an export started from the Export button waits on the encoder. */
async function chevronNameMidExport(): Promise<string | null> {
  let release: (() => void) | undefined;
  held = new Promise<void>((resolve) => {
    release = resolve;
  });
  exportButton().click();
  await settle();
  if (waiting === 0) throw new Error("the export never reached the encoder");
  const name = chevron().getAttribute("aria-label");
  release?.();
  await exported();
  return name;
}

/** Opens the chevron's menu with one click and picks "Export `label`". */
async function pick(label: string): Promise<void> {
  chevron().click();
  await settle();
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (el) => el.textContent?.trim().startsWith("Export " + label) === true,
  );
  if (item === undefined) throw new Error("the format menu has no Export " + label);
  item.click();
}

const LABEL: Readonly<Record<Format, string>> = {
  "image/png": "PNG",
  "image/jpeg": "JPEG",
  "image/webp": "WebP",
};

const flags = fc.record({ jpeg: fc.boolean(), webp: fc.boolean() });
const canvases = fc.record({ probe: flags, honors: flags }).map(({ probe, honors }): Canvas => ({
  probe: { "image/png": true, "image/jpeg": probe.jpeg, "image/webp": probe.webp },
  writes: {
    "image/png": "image/png",
    "image/jpeg": honors.jpeg ? "image/jpeg" : "image/png",
    "image/webp": honors.webp ? "image/webp" : "image/png",
  },
}));
const exports = canvases.chain((machine) =>
  fc
    .constantFrom(...CATALOG.filter((format) => machine.probe[format]))
    .map((requested) => ({ canvas: machine, requested })),
);

describe("fix 54f4194: the shell reports what an export wrote", () => {
  it("counts export_completed under the format the image export really wrote, not the one picked", async () => {
    await fc.assert(
      fc.asyncProperty(exports, async (run) => {
        canvas = run.canvas;
        await withOpenImage(async (page) => {
          page.track.mockClear();
          await pick(LABEL[run.requested]);
          await exported();
          const completed = page.track.mock.calls.filter(([name]) => name === "export_completed");
          expect(completed).toEqual([
            [
              "export_completed",
              { kind: "image", format: REPORTED[run.canvas.writes[run.requested]] },
            ],
          ]);
        });
      }),
      // A JPEG the canvas writes as PNG is the case the old shell counted wrong; every run checks it.
      {
        numRuns: 16,
        examples: [
          [
            {
              canvas: {
                probe: { "image/png": true, "image/jpeg": true, "image/webp": false },
                writes: {
                  "image/png": "image/png",
                  "image/jpeg": "image/png",
                  "image/webp": "image/png",
                },
              },
              requested: "image/jpeg",
            },
          ],
        ],
      },
    );
  }, 120_000);

  it('names the format chevron "Export format", idle and while an export runs', async () => {
    await fc.assert(
      fc.asyncProperty(canvases, fc.boolean(), async (machine, midExport) => {
        canvas = machine;
        await withOpenImage(async () => {
          const name = midExport
            ? await chevronNameMidExport()
            : chevron().getAttribute("aria-label");
          expect(name).toBe("Export format");
        });
      }),
      { numRuns: 8 },
    );
  }, 120_000);
});
