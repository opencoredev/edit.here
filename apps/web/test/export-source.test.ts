import { createImageDocument, type ImageDocumentState, type ImageLayer } from "@edit-here/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeHere } from "../src/editors/image/decode";
import type { ExportSource } from "../src/editors/image/export-source";
import type { ImageHeader } from "../src/lib/image-header";

/** A Worker constructor the browser refuses, as under a Content Security Policy. */
function refusedWorker(): never {
  throw new DOMException("Refused to create a worker.", "SecurityError");
}

class FakeBitmap {
  closed = false;
  constructor(
    readonly width = 10,
    readonly height = 10,
  ) {}
  close(): void {
    this.closed = true;
  }
}

const pageExport = vi.fn<() => Promise<Blob>>(
  async () => new Blob(["page"], { type: "image/png" }),
);

vi.mock("../src/editors/image/render", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/editors/image/render")>()),
  exportImageBlob: pageExport,
}));

/** A decode the test settles when it chooses, as a slow phone decode of a large layer. */
type PendingDecode = { readonly settle: () => FakeBitmap; readonly args: readonly unknown[] };

const SOURCE = { width: 4000, height: 3000 };
const HEADER: ImageHeader = {
  stored: { width: 8000, height: 6000 },
  orientation: 1,
  orientationField: null,
};

function layer(assetId: string, rect: ImageLayer["rect"]): ImageLayer {
  return {
    id: "layer-" + assetId,
    kind: "image",
    assetId,
    rect,
    naturalWidth: HEADER.stored.width,
    naturalHeight: HEADER.stored.height,
    radius: 0,
  };
}

function stateWith(layers: readonly ImageLayer[]): ImageDocumentState {
  return { ...createImageDocument(SOURCE), annotations: layers };
}

function fileLayer(header: ImageHeader = HEADER) {
  return { kind: "file", file: new Blob(["jpeg"]), header } as const;
}

/** A canvas whose 2D context accepts any call, so exports draw without a browser. */
function stubCanvas(): void {
  const noop = (): undefined => undefined;
  const context = new Proxy({}, { get: () => noop, set: () => true });
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext(): unknown {
        return context;
      }
    },
  );
}

describe("exportWithSources decoding image layers", () => {
  let decodes: PendingDecode[] = [];

  beforeEach(() => {
    vi.resetModules();
    pageExport.mockClear();
    decodes = [];
    vi.stubGlobal(
      "createImageBitmap",
      (...args: unknown[]) =>
        new Promise<FakeBitmap>((resolve) => {
          decodes.push({
            args,
            settle: () => {
              const bitmap = new FakeBitmap();
              resolve(bitmap);
              return bitmap;
            },
          });
        }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const untilDecodes = async (count: number) => {
    await vi.waitFor(() => expect(decodes.length).toBeGreaterThanOrEqual(count), {
      timeout: 1_000,
      interval: 1,
    });
  };

  it("starts no further decode once cancelled during a layer decode", async () => {
    const { exportWithSources } = await import("../src/editors/image/export-source");
    const controller = new AbortController();
    const exporting = exportWithSources(
      {
        source: { kind: "bitmap", bitmap: new FakeBitmap() as unknown as ImageBitmap },
        sourceSize: SOURCE,
        state: stateWith([
          layer("a", { x: 0, y: 0, width: 1, height: 1 }),
          layer("b", { x: 0.5, y: 0.5, width: 0.25, height: 0.25 }),
        ]),
        layers: new Map([
          ["a", fileLayer()],
          ["b", fileLayer()],
        ]),
        format: "image/webp",
      },
      controller.signal,
      decodeHere,
    );
    const failed = exporting.then(
      () => null,
      (cause: unknown) => cause,
    );
    await untilDecodes(1);
    controller.abort();
    const inFlight = decodes[0]?.settle();
    const cause = await failed;
    expect(cause).toBeInstanceOf(DOMException);
    expect((cause as DOMException).name).toBe("AbortError");
    // Give a wrongly continuing loop the chance to start its next decode.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(decodes).toHaveLength(1);
    expect(inFlight?.closed).toBe(true);
    expect(pageExport).not.toHaveBeenCalled();
  });

  it("turns no EXIF-turned layer once cancelled during its scaled decode", async () => {
    stubCanvas();
    const { exportWithSources } = await import("../src/editors/image/export-source");
    const controller = new AbortController();
    const exporting = exportWithSources(
      {
        source: { kind: "bitmap", bitmap: new FakeBitmap() as unknown as ImageBitmap },
        sourceSize: SOURCE,
        state: stateWith([layer("a", { x: 0, y: 0, width: 0.25, height: 0.25 })]),
        layers: new Map([["a", fileLayer({ ...HEADER, orientation: 6 })]]),
        format: "image/webp",
      },
      controller.signal,
      decodeHere,
    );
    const failed = exporting.then(
      () => null,
      (cause: unknown) => cause,
    );
    await untilDecodes(1);
    expect(decodes[0]?.args[1]).toMatchObject({ resizeQuality: "high" });
    controller.abort();
    const inFlight = decodes[0]?.settle();
    const cause = await failed;
    expect((cause as DOMException).name).toBe("AbortError");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(decodes).toHaveLength(1);
    expect(inFlight?.closed).toBe(true);
    expect(pageExport).not.toHaveBeenCalled();
  });

  it.each([
    ["no worker in this browser", undefined],
    ["the browser refuses one", refusedWorker],
  ])(
    "fails a page export of layer files, decoding nothing on the page: %s",
    async (_name, worker) => {
      vi.stubGlobal("Worker", worker);
      const { exportImage } = await import("../src/editors/image/export-client");
      const { DECODER_FAILED_MESSAGE } = await import("../src/editors/image/decode-client");
      const exporting = exportImage({
        source: { kind: "bitmap", bitmap: new FakeBitmap() as unknown as ImageBitmap },
        sourceSize: SOURCE,
        state: stateWith([
          layer("a", { x: 0, y: 0, width: 1, height: 1 }),
          layer("b", { x: 0, y: 0, width: 0.5, height: 0.5 }),
        ]),
        layers: new Map([
          ["a", fileLayer()],
          ["b", fileLayer()],
        ]),
        format: "image/webp",
      });
      await expect(exporting).rejects.toMatchObject({ message: DECODER_FAILED_MESSAGE });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(decodes).toHaveLength(0);
      expect(pageExport).not.toHaveBeenCalled();
    },
  );

  it("stops reading layer regions once cancelled while drawing strips", async () => {
    stubCanvas();
    const { exportWithSources } = await import("../src/editors/image/export-source");
    const controller = new AbortController();
    const exporting = exportWithSources(
      {
        source: { kind: "bitmap", bitmap: new FakeBitmap(4000, 3000) as unknown as ImageBitmap },
        sourceSize: SOURCE,
        state: stateWith([
          layer("a", { x: 0, y: 0, width: 1, height: 1 }),
          layer("b", { x: 0, y: 0, width: 0.5, height: 0.5 }),
        ]),
        layers: new Map([
          ["a", fileLayer()],
          ["b", fileLayer()],
        ]),
        format: "image/png",
      },
      controller.signal,
      decodeHere,
    );
    const failed = exporting.then(
      () => null,
      (cause: unknown) => cause,
    );
    await untilDecodes(1);
    // A region read: the file, then the region's x, y, width and height.
    expect(decodes[0]?.args.length).toBeGreaterThanOrEqual(5);
    const cancelled = performance.now();
    controller.abort();
    const inFlight = decodes[0]?.settle();
    const cause = await failed;
    expect(performance.now() - cancelled).toBeLessThan(1_000);
    expect((cause as DOMException).name).toBe("AbortError");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(decodes).toHaveLength(1);
    expect(inFlight?.closed).toBe(true);
    expect(pageExport).not.toHaveBeenCalled();
  });

  it("reads a bitmap's file in regions, rather than copying the bitmap, when drawing strips", async () => {
    const { copySource, drawsInStrips } = await import("../src/editors/image/export-source");
    const file = fileLayer();
    const bitmap = new FakeBitmap() as unknown as ImageBitmap;
    const source = { kind: "bitmap", bitmap, file } as const;
    const layers = new Map([["a", fileLayer()]]);
    expect(drawsInStrips({ source, layers, format: "image/jpeg" })).toBe(true);
    expect(drawsInStrips({ source, layers: new Map(), format: "image/jpeg" })).toBe(false);
    expect(drawsInStrips({ source, layers, format: "image/webp" })).toBe(false);
    expect(await copySource(source, true)).toBe(file);
    expect(decodes).toHaveLength(0);
    const copying = copySource(source, false);
    await untilDecodes(1);
    expect(decodes[0]?.args).toEqual([bitmap]);
    const copy = decodes[0]?.settle();
    expect(await copying).toEqual({ kind: "bitmap", bitmap: copy });
  });

  it("decodes a layer file drawn smaller than its picture at the size it is drawn", async () => {
    const { exportWithSources } = await import("../src/editors/image/export-source");
    const exporting = exportWithSources(
      {
        source: { kind: "bitmap", bitmap: new FakeBitmap() as unknown as ImageBitmap },
        sourceSize: SOURCE,
        // An 8000 x 6000 picture over a quarter of a 4000 x 3000 base: 1000 x 750 on the canvas.
        state: stateWith([layer("a", { x: 0, y: 0, width: 0.25, height: 0.25 })]),
        layers: new Map([["a", fileLayer()]]),
        format: "image/webp",
      },
      undefined,
      decodeHere,
    );
    await untilDecodes(1);
    const decoded = decodes[0]?.settle();
    await exporting;
    expect(decodes[0]?.args[1]).toMatchObject({ resizeWidth: 1000, resizeHeight: 750 });
    expect(decoded?.closed).toBe(true);
  });

  it("decodes only the layers an annotation draws", async () => {
    const { exportWithSources } = await import("../src/editors/image/export-source");
    const undoOnly = new FakeBitmap();
    const drawnBitmap = new FakeBitmap();
    const blob = await exportWithSources(
      {
        source: { kind: "bitmap", bitmap: new FakeBitmap() as unknown as ImageBitmap },
        sourceSize: SOURCE,
        state: stateWith([layer("drawn", { x: 0, y: 0, width: 0.5, height: 0.5 })]),
        layers: new Map<string, ExportSource>([
          ["undo", fileLayer()],
          ["drawn", { kind: "bitmap", bitmap: drawnBitmap as unknown as ImageBitmap }],
          ["undo-bitmap", { kind: "bitmap", bitmap: undoOnly as unknown as ImageBitmap }],
        ]),
        format: "image/png",
      },
      undefined,
      decodeHere,
    );
    expect(await blob.text()).toBe("page");
    expect(decodes).toHaveLength(0);
    const passed = pageExport.mock.calls[0] as unknown as [
      { layers: ReadonlyMap<string, unknown> },
    ];
    expect([...passed[0].layers.keys()]).toEqual(["drawn"]);
  });
});
