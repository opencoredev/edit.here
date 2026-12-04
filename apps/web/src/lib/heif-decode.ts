import { isHeifContainer, MAX_HEIF_BYTES } from "@edit-here/core";
import notice from "virtual:libheif-notice";
import type { HeifRequest, HeifResponse } from "./heif-worker";

/**
 * libheif's LGPL notice as this build wrote it, naming this build's commit. It ships in this lazy
 * chunk so an editor left open across a deploy still shows its own build's notice.
 */
export const libheifNotice = new Blob([notice], { type: "text/plain;charset=utf-8" });

/** Bytes enough for the `ftyp` box and its compatible brands. */
const SNIFF_BYTES = 64;
/** How long a decode may take, wasm download included, before it is given up. */
const DECODE_DEADLINE_MS = 60_000;

function aborted(): DOMException {
  return new DOMException("Aborted", "AbortError");
}

async function decodeHeif(file: Blob, signal: AbortSignal | undefined): Promise<ImageBitmap> {
  if (file.size > MAX_HEIF_BYTES) throw new Error("This HEIF photo is too large to open.");
  const bytes = await file.arrayBuffer();
  if (signal?.aborted === true) throw aborted();
  const worker = new Worker(new URL("./heif-worker.ts", import.meta.url), {
    type: "module",
    name: "heif-decode",
  });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<ImageBitmap>((resolve, reject) => {
      deadline = setTimeout(
        () => reject(new Error("The HEIF decoder took too long.")),
        DECODE_DEADLINE_MS,
      );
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
      worker.addEventListener("messageerror", () => {
        signal?.removeEventListener("abort", onAbort);
        reject(new Error("This HEIF image couldn't be decoded."));
      });
      const request: HeifRequest = { bytes };
      worker.postMessage(request, [bytes]);
    });
  } finally {
    clearTimeout(deadline);
    worker.terminate();
  }
}

/**
 * Decodes `file` with libheif in a worker when it is a HEIC/HEIF photo; otherwise rethrows
 * `cause`, the browser's own decode failure.
 */
export async function decodeHeifInstead(args: {
  readonly file: Blob;
  readonly cause: unknown;
  readonly signal: AbortSignal | undefined;
}): Promise<ImageBitmap> {
  const head = new Uint8Array(await args.file.slice(0, SNIFF_BYTES).arrayBuffer());
  if (!isHeifContainer(head)) throw args.cause;
  return decodeHeif(args.file, args.signal);
}
