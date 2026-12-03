import * as fc from "fast-check";
import { domAnimation, LazyMotion } from "motion/react";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { EditorToolbarActions } from "../../src/editors/types";

const page = await vi.hoisted(async () => {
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
  // Without WAAPI, Motion animates on its own frame loop; happy-dom's cancelled animations reject.
  const animate = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
  Reflect.deleteProperty(Element.prototype, "animate");
  return { animate, window, populated };
});

type Format = "image/png" | "image/jpeg" | "image/webp";
const CATALOG: readonly Format[] = ["image/png", "image/jpeg", "image/webp"];
const DOWNLOAD_NAME: Readonly<Record<Format, string>> = {
  "image/png": "photo-edited.png",
  "image/jpeg": "photo-edited.jpg",
  "image/webp": "photo-edited.webp",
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
    return Promise.resolve(new Blob([new Uint8Array([1])], { type: written(options?.type) }));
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

const downloads: { readonly name: string; readonly type: string }[] = [];
const blobsByUrl = new Map<string, Blob>();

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
  replace(HTMLCanvasElement.prototype, "toBlob", (callback: BlobCallback, type?: string) =>
    callback(new Blob([new Uint8Array([1])], { type: written(type) })),
  );
  let urls = 0;
  replace(URL, "createObjectURL", (blob: unknown) => {
    urls += 1;
    const url = "blob:test/" + urls;
    if (blob instanceof Blob) blobsByUrl.set(url, blob);
    return url;
  });
  replace(URL, "revokeObjectURL", () => {});
  replace(HTMLAnchorElement.prototype, "click", function (this: HTMLAnchorElement) {
    const blob = blobsByUrl.get(this.href);
    if (this.download !== "" && blob !== undefined) {
      downloads.push({ name: this.download, type: blob.type });
    }
  });
});

afterAll(async () => {
  for (const { target, key, was } of replaced.toReversed()) {
    if (was === undefined) Reflect.deleteProperty(target, key);
    else Object.defineProperty(target, key, was);
  }
  if (page.animate !== undefined) Object.defineProperty(Element.prototype, "animate", page.animate);
  await page.window.happyDOM.abort();
  await page.window.happyDOM.close();
  for (const key of page.populated.keys) Reflect.deleteProperty(globalThis, key);
  for (const [key, descriptor] of page.populated.originals) {
    Object.defineProperty(globalThis, key, descriptor);
  }
});

/** Runs `work`, then lets the editor commit what it scheduled before Export reads it. */
async function settled(work: () => unknown): Promise<void> {
  await work();
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Opens photo.png in a fresh copy of the image editor (new modules, so nothing a previous run
 * probed is remembered), runs `use` with its latest registered actions, and closes it.
 */
async function withEditor(
  use: (actions: () => EditorToolbarActions) => Promise<void>,
): Promise<void> {
  vi.resetModules();
  const [{ ImageEditor }, { GraphicalProvider, theme, Tooltip }] = await Promise.all([
    import("../../src/editors/image/ImageEditor"),
    import("../../src/components/graphical/index"),
  ]);
  let latest: EditorToolbarActions = {};
  const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "photo.png", {
    type: "image/png",
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    const editor = createElement(ImageEditor, {
      file,
      meta: { id: "s1", name: file.name, mimeType: file.type, size: file.size, kind: "image" },
      onStatus: () => {},
      onRegisterActions: (actions: EditorToolbarActions) => {
        latest = actions;
      },
      onReplaceFile: () => {},
      colorMode: "dark",
    });
    // The shell's providers, as App mounts every editor inside them.
    root.render(
      createElement(
        LazyMotion,
        { features: domAnimation },
        createElement(GraphicalProvider, {
          document: theme,
          colorMode: "dark",
          // oxlint-disable-next-line react/no-children-prop -- no JSX in a .ts test; its props type requires children
          children: createElement(Tooltip.Provider, { delay: 350 }, editor),
        }),
      ),
    );
    await vi.waitFor(
      () => {
        if (latest.exportFile === undefined) throw new Error("the image has not decoded");
      },
      { timeout: 20_000, interval: 5 },
    );
    await use(() => latest);
  } finally {
    root.unmount();
    container.remove();
  }
}

const flags = fc.record({ jpeg: fc.boolean(), webp: fc.boolean() });
const runs = fc
  .record({ probe: flags, honors: flags, via: fc.constantFrom("menu", "selection") })
  .chain(({ probe, honors, via }) => {
    const machine: Canvas = {
      probe: { "image/png": true, "image/jpeg": probe.jpeg, "image/webp": probe.webp },
      writes: {
        "image/png": "image/png",
        "image/jpeg": honors.jpeg ? "image/jpeg" : "image/png",
        "image/webp": honors.webp ? "image/webp" : "image/png",
      },
    };
    const offered = CATALOG.filter((format) => machine.probe[format]);
    // The menu offers only what it lists; a selection can be any saved choice.
    const requested = fc.constantFrom(...(via === "menu" ? offered : CATALOG));
    return requested.map((format) => ({ canvas: machine, offered, via, format }));
  });

describe("fix 1b0494f: image exports offer and name only what the browser really encodes", () => {
  it("offers exactly the encodable formats, exports a non-encodable choice as PNG, and names the file for the bytes", async () => {
    await fc.assert(
      fc.asyncProperty(runs, async (run) => {
        canvas = run.canvas;
        // What should be written: the choice where the probe says it encodes, else PNG, and
        // then whatever the encoder really hands back for that.
        const exported = run.canvas.probe[run.format] ? run.format : "image/png";
        const bytes = run.canvas.writes[exported];
        await withEditor(async (actions) => {
          expect(actions().exportFormats?.options.map((option) => option.id)).toEqual(run.offered);
          const before = downloads.length;
          // A saved choice shows as what it will export; the menu exports what was picked.
          let selected: string | null = null;
          if (run.via === "selection") {
            await settled(() => actions().exportFormats?.onSelect(run.format));
            selected = actions().exportFormats?.selected ?? null;
            await settled(() => actions().exportFile?.(undefined, new AbortController().signal));
          } else {
            await settled(() => actions().exportFile?.(run.format, new AbortController().signal));
          }
          expect(selected).toBe(run.via === "selection" ? exported : null);
          expect(downloads.slice(before)).toEqual([{ name: DOWNLOAD_NAME[bytes], type: bytes }]);
        });
      }),
      { numRuns: 40 },
    );
  }, 120_000);
});
