import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** A Worker constructor the browser refuses, as under a Content Security Policy. */
function refusedWorker(): never {
  throw new DOMException("Refused to create a worker.", "SecurityError");
}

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

describe("a page export's file decodes", () => {
  /** A decode worker; it answers only when `answer` is set, as a slow phone decode would not. */
  class DecodeWorker extends EventTarget {
    static all: DecodeWorker[] = [];
    static answer = false;
    /** An event the next worker fires at once, as one whose script does not load. */
    static failOnStart: "error" | null = null;
    /** An event a worker fires for each request, as one whose messages can't be read. */
    static failOnRequest: "messageerror" | null = null;
    requests: { readonly id: number }[] = [];
    terminated = false;
    constructor() {
      super();
      DecodeWorker.all.push(this);
      const failure = DecodeWorker.failOnStart;
      if (failure !== null) queueMicrotask(() => this.dispatchEvent(new Event(failure)));
    }
    postMessage(request: { readonly id: number }): void {
      this.requests.push(request);
      const failure = DecodeWorker.failOnRequest;
      if (failure !== null) {
        setTimeout(() => this.dispatchEvent(new MessageEvent(failure)), 0);
        return;
      }
      if (!DecodeWorker.answer) return;
      setTimeout(() => {
        const data = { id: request.id, kind: "done", bitmap: new FakeBitmap() };
        this.dispatchEvent(new MessageEvent("message", { data }));
      }, 0);
    }
    terminate(): void {
      this.terminated = true;
    }
  }

  let pageDecodes = 0;
  const args = {
    source: {
      kind: "file",
      file: new Blob(["jpeg"]),
      header: { stored: { width: 8000, height: 6000 }, orientation: 1, orientationField: null },
    },
    sourceSize: { width: 8000, height: 6000 },
    state: { annotations: [] },
    layers: new Map(),
    format: "image/webp",
  };

  beforeEach(() => {
    vi.resetModules();
    pageExport.mockClear();
    DecodeWorker.all = [];
    DecodeWorker.answer = false;
    DecodeWorker.failOnStart = null;
    DecodeWorker.failOnRequest = null;
    pageDecodes = 0;
    vi.stubGlobal("Worker", DecodeWorker);
    // No worker canvas: the export itself is drawn on the page.
    vi.stubGlobal("OffscreenCanvas", undefined);
    vi.stubGlobal("createImageBitmap", () => {
      pageDecodes += 1;
      return new Promise(() => undefined);
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("decodes in a worker that cancelling stops at once", async () => {
    const { exportImage } = await import("../src/editors/image/export-client");
    const controller = new AbortController();
    const failed = exportImage(args as never, controller.signal).then(
      () => null,
      (cause: unknown) => cause,
    );
    await vi.waitFor(() => expect(DecodeWorker.all[0]?.requests).toHaveLength(1), {
      timeout: 1_000,
      interval: 1,
    });
    const started = performance.now();
    controller.abort();
    // The decode stops with its worker, as the abort runs, not when the decode would end.
    expect(DecodeWorker.all[0]?.terminated).toBe(true);
    const cause = await failed;
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(cause).toBeInstanceOf(DOMException);
    expect(pageDecodes).toBe(0);
    expect(pageExport).not.toHaveBeenCalled();
  });

  /** Every way the decode worker can fail to run; none may decode on the page instead. */
  const cannotRun: readonly (readonly [string, () => void])[] = [
    ["no worker in this browser", () => vi.stubGlobal("Worker", undefined)],
    [
      "the browser refuses the worker, as a Content Security Policy does",
      () => vi.stubGlobal("Worker", refusedWorker),
    ],
    ["the worker's script does not load", () => (DecodeWorker.failOnStart = "error")],
    ["the worker can't read the request", () => (DecodeWorker.failOnRequest = "messageerror")],
  ];

  it.each(cannotRun)(
    "fails the export with the decoder error, decoding nothing on the page: %s",
    async (_name, setUp) => {
      setUp();
      const { exportImage } = await import("../src/editors/image/export-client");
      const { DECODER_FAILED_MESSAGE } = await import("../src/editors/image/decode-client");
      const started = performance.now();
      const cause = await exportImage(args as never).then(
        () => null,
        (failure: unknown) => failure,
      );
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(cause).toHaveProperty("message", DECODER_FAILED_MESSAGE);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(pageDecodes).toBe(0);
      expect(pageExport).not.toHaveBeenCalled();
      expect(DecodeWorker.all.every((worker) => worker.terminated)).toBe(true);
    },
  );

  it.each(cannotRun)(
    "cancels within a second, decoding nothing on the page: %s",
    async (_name, setUp) => {
      setUp();
      const { exportImage } = await import("../src/editors/image/export-client");
      const controller = new AbortController();
      const failed = exportImage(args as never, controller.signal).then(
        () => null,
        (cause: unknown) => cause,
      );
      const started = performance.now();
      controller.abort();
      const cause = await failed;
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(cause).toBeInstanceOf(Error);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(pageDecodes).toBe(0);
      expect(pageExport).not.toHaveBeenCalled();
    },
  );

  it.each(cannotRun)(
    "still exports, decoding nothing, a bitmap whose file it needn't read: %s",
    async (_name, setUp) => {
      setUp();
      const { exportImage } = await import("../src/editors/image/export-client");
      const blob = await exportImage({
        ...args,
        source: { kind: "bitmap", bitmap: new FakeBitmap(), file: args.source },
      } as never);
      expect(await blob.text()).toBe("page");
      expect(pageDecodes).toBe(0);
    },
  );

  it("stops the decode worker once the export is done", async () => {
    DecodeWorker.answer = true;
    const { exportImage } = await import("../src/editors/image/export-client");
    expect(await (await exportImage(args as never)).text()).toBe("page");
    expect(DecodeWorker.all).toHaveLength(1);
    expect(DecodeWorker.all[0]?.terminated).toBe(true);
    expect(pageDecodes).toBe(0);
  });

  it("fails the export, without decoding on the page, when the decode worker fails", async () => {
    const { exportImage } = await import("../src/editors/image/export-client");
    const { DECODER_FAILED_MESSAGE } = await import("../src/editors/image/decode-client");
    const failed = exportImage(args as never).then(
      () => null,
      (cause: unknown) => cause,
    );
    await vi.waitFor(() => expect(DecodeWorker.all[0]?.requests).toHaveLength(1), {
      timeout: 1_000,
      interval: 1,
    });
    DecodeWorker.all[0]?.dispatchEvent(new Event("error"));
    const cause = await failed;
    expect(cause).toBeInstanceOf(Error);
    expect(cause).toHaveProperty("message", DECODER_FAILED_MESSAGE);
    expect(DecodeWorker.all[0]?.terminated).toBe(true);
    expect(pageDecodes).toBe(0);
    expect(pageExport).not.toHaveBeenCalled();
  });

  it("cancels within a second after the decode worker fails", async () => {
    const { exportImage } = await import("../src/editors/image/export-client");
    const controller = new AbortController();
    const failed = exportImage(args as never, controller.signal).then(
      () => null,
      (cause: unknown) => cause,
    );
    await vi.waitFor(() => expect(DecodeWorker.all[0]?.requests).toHaveLength(1), {
      timeout: 1_000,
      interval: 1,
    });
    DecodeWorker.all[0]?.dispatchEvent(new Event("error"));
    const started = performance.now();
    controller.abort();
    const cause = await failed;
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(cause).toBeInstanceOf(Error);
    // Nothing is left decoding on the page, where the cancel could not stop it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pageDecodes).toBe(0);
    expect(pageExport).not.toHaveBeenCalled();
  });

  it("decodes nothing on the page once its worker has failed", async () => {
    const { startDecodeWorker, DECODER_FAILED_MESSAGE } =
      await import("../src/editors/image/decode-client");
    const decoder = startDecodeWorker();
    const first = decoder.decode(new Blob(["jpeg"])).catch((cause: unknown) => cause);
    DecodeWorker.all[0]?.dispatchEvent(new Event("error"));
    const later = decoder.decode(new Blob(["png"])).catch((cause: unknown) => cause);
    expect(await first).toHaveProperty("message", DECODER_FAILED_MESSAGE);
    expect(await later).toHaveProperty("message", DECODER_FAILED_MESSAGE);
    expect(DecodeWorker.all).toHaveLength(1);
    expect(DecodeWorker.all[0]?.requests).toHaveLength(1);
    expect(pageDecodes).toBe(0);
    decoder.stop();
  });

  it("fails a file the worker can't decode instead of decoding it on the page", async () => {
    const { startDecodeWorker } = await import("../src/editors/image/decode-client");
    const decoder = startDecodeWorker();
    const decoding = decoder.decode(new Blob(["bad"])).catch((cause: unknown) => cause);
    const worker = DecodeWorker.all[0];
    const id = worker?.requests[0]?.id;
    worker?.dispatchEvent(new MessageEvent("message", { data: { id, kind: "failed" } }));
    expect(await decoding).toBeInstanceOf(Error);
    expect(pageDecodes).toBe(0);
    decoder.stop();
    expect(worker?.terminated).toBe(true);
  });
});
