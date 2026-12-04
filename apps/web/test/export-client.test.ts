import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A worker that fails to start (its script 404s, say) while the page is still copying the
 * bitmaps for the first export. The export must fall back to the page, not wait forever.
 */
class DyingWorker extends EventTarget {
  static last: DyingWorker | null = null;
  posted = 0;
  constructor() {
    super();
    DyingWorker.last = this;
  }
  postMessage(): void {
    this.posted += 1;
  }
  terminate(): void {}
}

/** A worker that renders every export it is sent and answers with a blob. */
class AnsweringWorker extends EventTarget {
  static all: AnsweringWorker[] = [];
  terminated = false;
  answered = 0;
  constructor() {
    super();
    AnsweringWorker.all.push(this);
  }
  postMessage(request: { readonly id: number }, _transfer: readonly unknown[] = []): void {
    const blob = new Blob(["worker"], { type: "image/png" });
    setTimeout(() => {
      this.answered += 1;
      this.dispatchEvent(
        new MessageEvent("message", { data: { id: request.id, kind: "done", blob } }),
      );
    }, 0);
  }
  terminate(): void {
    this.terminated = true;
  }
}

class FakeBitmap {
  closed = false;
  close(): void {
    this.closed = true;
  }
}

/** A worker that keeps what each export sends it, and answers it. */
class RecordingWorker extends AnsweringWorker {
  static sent: { readonly request: unknown; readonly transfer: readonly unknown[] }[] = [];
  override postMessage(request: { readonly id: number }, transfer: readonly unknown[] = []): void {
    RecordingWorker.sent.push({ request, transfer });
    super.postMessage(request, transfer);
  }
}

const pageExport = vi.fn<() => Promise<Blob>>(
  async () => new Blob(["page"], { type: "image/png" }),
);

vi.mock("../src/editors/image/render", () => ({ exportImageBlob: pageExport }));

describe("exportImage", () => {
  beforeEach(() => {
    vi.resetModules();
    pageExport.mockClear();
    DyingWorker.last = null;
    vi.stubGlobal("Worker", DyingWorker);
    // Only its presence matters: the client checks `typeof OffscreenCanvas`.
    vi.stubGlobal("OffscreenCanvas", function OffscreenCanvas() {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("falls back to the page when the worker dies while bitmaps are copied", async () => {
    const copies: FakeBitmap[] = [];
    vi.stubGlobal("createImageBitmap", async () => {
      // The worker's error arrives while this copy is in flight.
      DyingWorker.last?.dispatchEvent(new Event("error"));
      const copy = new FakeBitmap();
      copies.push(copy);
      return copy;
    });
    const { exportImage } = await import("../src/editors/image/export-client");
    const args = {
      source: { kind: "bitmap", bitmap: new FakeBitmap() },
      sourceSize: { width: 10, height: 10 },
      state: { annotations: [] },
      layers: new Map(),
      format: "image/png",
    };
    const result = await Promise.race([
      exportImage(args as never),
      new Promise<"stuck">((resolve) => setTimeout(() => resolve("stuck"), 500)),
    ]);
    expect(result).not.toBe("stuck");
    expect(pageExport).toHaveBeenCalledTimes(1);
    expect(DyingWorker.last?.posted).toBe(0);
    expect(copies.every((copy) => copy.closed)).toBe(true);
  });
});

describe("the export worker's lifetime", () => {
  const args = {
    source: { kind: "bitmap", bitmap: new FakeBitmap() },
    sourceSize: { width: 10, height: 10 },
    state: { annotations: [] },
    layers: new Map(),
    format: "image/png",
  };

  beforeEach(() => {
    vi.resetModules();
    AnsweringWorker.all = [];
    vi.stubGlobal("Worker", AnsweringWorker);
    vi.stubGlobal("OffscreenCanvas", function OffscreenCanvas() {});
    vi.stubGlobal("createImageBitmap", async () => new FakeBitmap());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the worker while an editor holds it and stops it when the editor lets go", async () => {
    const { exportImage, holdExportWorker, warmExportWorker } =
      await import("../src/editors/image/export-client");
    const release = holdExportWorker();
    warmExportWorker();
    const blob = await exportImage(args as never);
    expect(await blob.text()).toBe("worker");
    await exportImage(args as never);
    expect(AnsweringWorker.all).toHaveLength(1);
    expect(AnsweringWorker.all[0]?.terminated).toBe(false);
    release();
    release();
    expect(AnsweringWorker.all[0]?.terminated).toBe(true);
  });

  it("lets an export running when the editor closes finish, then stops the worker", async () => {
    const { exportImage, holdExportWorker, warmExportWorker } =
      await import("../src/editors/image/export-client");
    const release = holdExportWorker();
    warmExportWorker();
    const exporting = exportImage(args as never);
    release();
    expect(AnsweringWorker.all[0]?.terminated).toBe(false);
    expect(await (await exporting).text()).toBe("worker");
    expect(AnsweringWorker.all[0]?.terminated).toBe(true);
  });

  it("sends the worker only the layers an annotation draws", async () => {
    RecordingWorker.sent = [];
    vi.stubGlobal("Worker", RecordingWorker);
    const copies: FakeBitmap[] = [];
    vi.stubGlobal("createImageBitmap", async () => {
      const copy = new FakeBitmap();
      copies.push(copy);
      return copy;
    });
    const { exportImage } = await import("../src/editors/image/export-client");
    const drawn = { id: "layer-1", kind: "image", assetId: "drawn" };
    const blob = await exportImage({
      ...args,
      state: { annotations: [drawn] },
      layers: new Map([
        ["undo-only", { kind: "bitmap", bitmap: new FakeBitmap() }],
        ["drawn", { kind: "bitmap", bitmap: new FakeBitmap() }],
        ["undo-only-file", { kind: "file", file: new Blob(["x"]), header: {} }],
      ]),
    } as never);
    expect(await blob.text()).toBe("worker");
    expect(RecordingWorker.sent).toHaveLength(1);
    const sent = RecordingWorker.sent[0] as {
      request: { layers: readonly (readonly [string, unknown])[] };
      transfer: readonly unknown[];
    };
    expect(sent.request.layers.map(([assetId]) => assetId)).toEqual(["drawn"]);
    // The base and the drawn layer: no copy of an undo-only bitmap is made or transferred.
    expect(copies).toHaveLength(2);
    expect(sent.transfer).toEqual(copies);
  });

  it("starts a fresh worker for the next editor", async () => {
    const { exportImage, holdExportWorker, warmExportWorker } =
      await import("../src/editors/image/export-client");
    const releaseFirst = holdExportWorker();
    warmExportWorker();
    expect(await (await exportImage(args as never)).text()).toBe("worker");
    releaseFirst();
    expect(AnsweringWorker.all.map((worker) => worker.terminated)).toEqual([true]);

    const releaseSecond = holdExportWorker();
    warmExportWorker();
    expect(await (await exportImage(args as never)).text()).toBe("worker");
    expect(AnsweringWorker.all.map((worker) => worker.answered)).toEqual([1, 1]);
    expect(AnsweringWorker.all.map((worker) => worker.terminated)).toEqual([true, false]);
    releaseSecond();
    expect(AnsweringWorker.all.map((worker) => worker.terminated)).toEqual([true, true]);
  });
});
