import { exportFileName, type ImageExportFormat } from "@edit-here/core";
import * as fc from "fast-check";
import { domAnimation, LazyMotion } from "motion/react";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GraphicalProvider, theme, Tooltip } from "../../src/components/graphical/index";
import type { EditorToolbarActions } from "../../src/editors/types";

await vi.hoisted(async () => {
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
  Reflect.deleteProperty(Element.prototype, "animate");
});

/** Safari's canvas: it encodes PNG and JPEG, and asked for WebP quietly hands back a PNG. */
const ENCODES: ReadonlySet<string> = new Set(["image/png", "image/jpeg"]);
const encodedType = (requested: string | undefined): string =>
  requested !== undefined && ENCODES.has(requested) ? requested : "image/png";

/** A 2D context that draws nothing: the test reads only what the encoder returns. */
function blankContext(canvas: object): object {
  const fields: Record<string | symbol, unknown> = {
    canvas,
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

class SafariOffscreenCanvas {
  width: number;
  height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  getContext() {
    return blankContext(this);
  }
  convertToBlob(options?: { readonly type?: string }) {
    return Promise.resolve(new Blob([new Uint8Array([1])], { type: encodedType(options?.type) }));
  }
  transferToImageBitmap() {
    return { width: this.width, height: this.height, close: () => {} };
  }
}

const downloads: { readonly name: string; readonly type: string }[] = [];
const blobsByUrl = new Map<string, Blob>();
let latest: EditorToolbarActions = {};
let root: Root;

beforeAll(async () => {
  vi.stubGlobal("Worker", undefined);
  vi.stubGlobal("OffscreenCanvas", SafariOffscreenCanvas);
  vi.stubGlobal("createImageBitmap", async (source: unknown) => {
    const size =
      typeof source === "object" && source !== null && "width" in source && "height" in source
        ? { width: Number(source.width) || 640, height: Number(source.height) || 480 }
        : { width: 640, height: 480 };
    return { ...size, close: () => {} };
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    return blankContext(this) as CanvasRenderingContext2D;
  });
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(
    (type?: string) => `data:${encodedType(type)};base64,`,
  );
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
    (callback: BlobCallback, type?: string) =>
      callback(new Blob([new Uint8Array([1])], { type: encodedType(type) })),
  );
  let urls = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => {
    urls += 1;
    const url = `blob:test/${urls}`;
    if (blob instanceof Blob) blobsByUrl.set(url, blob);
    return url;
  });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    const blob = blobsByUrl.get(this.href);
    if (this.download !== "" && blob !== undefined) {
      downloads.push({ name: this.download, type: blob.type });
    }
  });

  const { ImageEditor } = await import("../../src/editors/image/ImageEditor");
  const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "photo.png", {
    type: "image/png",
  });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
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
}, 30_000);

afterAll(() => {
  root.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const FORMATS: readonly ImageExportFormat[] = ["image/png", "image/jpeg", "image/webp"];

describe("fix 1b0494f: image exports offer and name only what the browser really encodes", () => {
  it("offers only encodable formats, and names each download for the bytes it holds", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...FORMATS),
        fc.constantFrom("menu", "selection"),
        async (format, via) => {
          const offered = latest.exportFormats?.options.map((option) => option.id) ?? [];
          expect(offered.filter((id) => !ENCODES.has(id))).toEqual([]);
          const exportFile = latest.exportFile;
          if (exportFile === undefined) throw new Error("the editor offers no export");
          const before = downloads.length;
          if (via === "selection") {
            latest.exportFormats?.onSelect(format);
            // Let the editor commit the choice before Export reads it.
            for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
            const current = latest.exportFile;
            if (current === undefined) throw new Error("the editor offers no export");
            await current();
          } else {
            await exportFile(format);
          }
          const download = downloads.at(before);
          if (download === undefined) throw new Error("the export downloaded nothing");
          expect(downloads).toHaveLength(before + 1);
          expect(download.name).toBe(
            exportFileName("photo.png", encodedTypeAsFormat(download.type)),
          );
        },
      ),
      { numRuns: 12 },
    );
  }, 30_000);
});

function encodedTypeAsFormat(type: string): ImageExportFormat {
  const format = FORMATS.find((f) => f === type);
  if (format === undefined) throw new Error(`the encoder returned ${type}`);
  return format;
}
