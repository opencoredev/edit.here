// @vitest-environment happy-dom
import { MAX_HEIF_BYTES } from "@edit-here/core";
import { afterEach, describe, expect, it, vi } from "vitest";

const libheif = vi.hoisted(() => ({
  size: { width: 0, height: 0 },
  display: vi.fn<(target: ImageData, done: (result: ImageData | null) => void) => void>(),
  free: vi.fn<() => void>(),
}));

vi.mock("libheif-js/libheif-wasm/libheif.js", () => ({
  default: (options: { readonly onRuntimeInitialized: () => void }) => {
    queueMicrotask(options.onRuntimeInitialized);
    return {
      HeifDecoder: class {
        decode() {
          return [
            {
              is_primary: () => true,
              get_width: () => libheif.size.width,
              get_height: () => libheif.size.height,
              is_premultiplied_alpha: () => false,
              display: libheif.display,
              free: libheif.free,
            },
          ];
        }
      },
    };
  },
}));

/** A HEIC file's `ftyp` box, so the sniff sends it to libheif. */
const HEIC_HEAD = new Uint8Array([
  0,
  0,
  0,
  24,
  ...[..."ftypheic"].map((c) => c.charCodeAt(0)),
  0,
  0,
  0,
  0,
  ...[..."mif1heic"].map((c) => c.charCodeAt(0)),
]);

class FakeWorker {
  static created = 0;
  readonly listeners = new Map<string, (event: { readonly data: unknown }) => void>();
  constructor() {
    FakeWorker.created += 1;
  }
  addEventListener(type: string, listener: (event: { readonly data: unknown }) => void) {
    this.listeners.set(type, listener);
  }
  postMessage() {
    this.listeners.get("message")?.({ data: { kind: "decoded", bitmap: "bitmap" } });
  }
  terminate() {}
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  FakeWorker.created = 0;
});

/** A HEIC file that reports `size` bytes without holding them. */
function heicOfSize(size: number) {
  const arrayBuffer = vi.fn<() => Promise<ArrayBuffer>>(async () => new ArrayBuffer(8));
  const file = { size, slice: () => new Blob([HEIC_HEAD]), arrayBuffer };
  return { file: file as unknown as Blob, arrayBuffer };
}

describe("HEIF decode limits", () => {
  it("refuses a HEIC file over the byte cap before reading it or starting the worker", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const { decodeHeifInstead } = await import("../src/lib/heif-decode");
    const { file, arrayBuffer } = heicOfSize(MAX_HEIF_BYTES + 1);
    await expect(
      decodeHeifInstead({ file, cause: new Error("browser"), signal: undefined }),
    ).rejects.toThrow("too large");
    expect(arrayBuffer).not.toHaveBeenCalled();
    expect(FakeWorker.created).toBe(0);
  });

  it("hands a HEIC file at the byte cap to the worker", async () => {
    vi.stubGlobal("Worker", FakeWorker);
    const { decodeHeifInstead } = await import("../src/lib/heif-decode");
    const { file, arrayBuffer } = heicOfSize(MAX_HEIF_BYTES);
    await expect(
      decodeHeifInstead({ file, cause: new Error("browser"), signal: undefined }),
    ).resolves.toBe("bitmap");
    expect(arrayBuffer).toHaveBeenCalledOnce();
    expect(FakeWorker.created).toBe(1);
  });

  it("refuses a picture whose declared size is over the pixel budget before decoding it", async () => {
    vi.stubGlobal("fetch", async () => new Response(new ArrayBuffer(8)));
    const { decode } = await import("../src/lib/heif-worker");
    libheif.size = { width: 65_535, height: 65_535 };
    await expect(decode(new ArrayBuffer(8))).rejects.toThrow("too large");
    expect(libheif.display).not.toHaveBeenCalled();
    expect(libheif.free).toHaveBeenCalledOnce();
  });

  it("decodes a picture within the budget", async () => {
    vi.stubGlobal("fetch", async () => new Response(new ArrayBuffer(8)));
    vi.stubGlobal("createImageBitmap", async () => "bitmap");
    libheif.display.mockImplementation((target, done) => done(target));
    const { decode } = await import("../src/lib/heif-worker");
    libheif.size = { width: 4, height: 3 };
    await expect(decode(new ArrayBuffer(8))).resolves.toBe("bitmap");
    expect(libheif.display).toHaveBeenCalledOnce();
  });
});
