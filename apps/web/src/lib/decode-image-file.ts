import { isHeifContainer } from "@edit-here/core";
import type { HeifRequest, HeifResponse } from "./heif-worker";

/** Bytes enough for the `ftyp` box and its compatible brands. */
const SNIFF_BYTES = 64;

function aborted(): DOMException {
  return new DOMException("Aborted", "AbortError");
}

async function decodeHeif(file: Blob, signal: AbortSignal | undefined): Promise<ImageBitmap> {
  const bytes = await file.arrayBuffer();
  if (signal?.aborted === true) throw aborted();
  const worker = new Worker(new URL("./heif-worker.ts", import.meta.url), {
    type: "module",
    name: "heif-decode",
  });
  try {
    return await new Promise<ImageBitmap>((resolve, reject) => {
      const onAbort = () => reject(aborted());
      signal?.addEventListener("abort", onAbort, { once: true });
      worker.addEventListener("message", (event: MessageEvent<HeifResponse>) => {
        signal?.removeEventListener("abort", onAbort);
        const response = event.data;
        switch (response.kind) {
          case "decoded":
            resolve(response.bitmap);
            return;
          case "failed":
            reject(new Error(response.message));
            return;
          default: {
            const _exhaustive: never = response;
            return _exhaustive;
          }
        }
      });
      worker.addEventListener("error", () => {
        signal?.removeEventListener("abort", onAbort);
        reject(new Error("The HEIF decoder didn't start."));
      });
      const request: HeifRequest = { bytes };
      worker.postMessage(request, [bytes]);
    });
  } finally {
    worker.terminate();
  }
}

/**
 * Decodes an image file to a bitmap with EXIF orientation applied. The browser decodes it where it
 * can; a HEIC/HEIF photo it can't read (Chrome, Firefox) goes to libheif in a worker, so the
 * decoder and its wasm load only for such a file.
 */
export async function decodeImageFile(file: Blob, signal?: AbortSignal): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(file);
  } catch (cause) {
    const head = new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer());
    if (!isHeifContainer(head)) throw cause;
    return decodeHeif(file, signal);
  }
}
