/**
 * Decodes files in a worker (`decode-worker.ts`) for an export drawn on the page. The browser
 * can't stop a `createImageBitmap` it has started, but it can stop a worker: cancelling the
 * export stops the worker, and with it the decode. Nothing is ever decoded on the page, where
 * cancelling could not stop it: where no worker can run, the export fails instead.
 */
import type { Decode, DecodeRequest, DecodeResponse } from "./decode";

export type FileDecoder = {
  readonly decode: Decode;
  /** Stops the worker and every decode it runs; those not done reject with `reason`. */
  readonly stop: (reason?: unknown) => void;
};

/** The decode worker failed (its script did not load, or it crashed). */
export const DECODER_FAILED_MESSAGE =
  "The image decoder couldn't run. Reload edit.here and export again.";
/**
 * Decoding when no decode worker can run (none in this browser, or the browser refused one, as a
 * Content Security Policy does): the export fails with the decoder error instead.
 */
export const refuseDecode: Decode = () => Promise.reject(new Error(DECODER_FAILED_MESSAGE));

/** The worker could not decode a file. */
const DECODE_FAILED_MESSAGE = "The browser could not decode an image in this export.";

type Waiting = {
  readonly resolve: (bitmap: ImageBitmap) => void;
  readonly reject: (cause: unknown) => void;
};

type DecoderState =
  | { readonly kind: "running" }
  /** The worker failed; this export's decodes reject with `cause`. */
  | { readonly kind: "broken"; readonly cause: Error }
  | { readonly kind: "stopped" };

/**
 * A worker that decodes for one export. A worker that can't start, fails, or can't decode a file
 * fails the export's decodes instead of decoding on the page; an export that decodes nothing
 * still finishes.
 */
export function startDecodeWorker(): FileDecoder {
  let worker: Worker;
  try {
    if (typeof Worker === "undefined") return { decode: refuseDecode, stop: () => undefined };
    worker = new Worker(new URL("./decode-worker.ts", import.meta.url), {
      type: "module",
      name: "image-decode",
    });
  } catch {
    return { decode: refuseDecode, stop: () => undefined };
  }
  const waiting = new Map<number, Waiting>();
  let nextId = 1;
  let state: DecoderState = { kind: "running" };

  const end = (next: Exclude<DecoderState, { kind: "running" }>, reason: unknown) => {
    if (state.kind !== "running") return;
    state = next;
    worker.terminate();
    for (const entry of waiting.values()) entry.reject(reason);
    waiting.clear();
  };

  worker.addEventListener("message", (event: MessageEvent<DecodeResponse>) => {
    const response = event.data;
    const entry = waiting.get(response.id);
    if (entry === undefined) {
      if (response.kind === "done") response.bitmap.close();
      return;
    }
    waiting.delete(response.id);
    switch (response.kind) {
      case "done":
        entry.resolve(response.bitmap);
        break;
      case "failed":
        entry.reject(new Error(DECODE_FAILED_MESSAGE));
        break;
      default: {
        const _exhaustive: never = response;
        return _exhaustive;
      }
    }
  });
  // The script did not load, or the worker crashed: this export fails rather than decode on the
  // page, where cancelling it could not stop the decode.
  const fail = () => {
    const cause = new Error(DECODER_FAILED_MESSAGE);
    end({ kind: "broken", cause }, cause);
  };
  worker.addEventListener("error", fail);
  worker.addEventListener("messageerror", fail);

  return {
    decode: (file, rect, size) => {
      switch (state.kind) {
        case "broken":
          return Promise.reject(state.cause);
        case "stopped":
          return Promise.reject(new DOMException("The decode was stopped.", "AbortError"));
        case "running": {
          const request: DecodeRequest = { id: nextId++, file, rect, size };
          return new Promise<ImageBitmap>((resolve, reject) => {
            waiting.set(request.id, { resolve, reject });
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a page posts to its own worker; there is no origin to name
            worker.postMessage(request);
          });
        }
        default: {
          const _exhaustive: never = state;
          return _exhaustive;
        }
      }
    },
    stop: (reason = new DOMException("The decode was stopped.", "AbortError")) =>
      end({ kind: "stopped" }, reason),
  };
}
