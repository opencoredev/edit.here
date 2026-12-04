/**
 * Decodes files in a worker (`decode-worker.ts`) for an export drawn on the page. The browser
 * can't stop a `createImageBitmap` it has started, but it can stop a worker: cancelling the
 * export stops the worker, and with it the decode.
 */
import { decodeHere, type Decode, type DecodeRequest, type DecodeResponse } from "./decode";

export type FileDecoder = {
  readonly decode: Decode;
  /** Stops the worker and every decode it runs; those not done reject with `reason`. */
  readonly stop: (reason?: unknown) => void;
};

const onPage = ({ file, rect, size }: DecodeRequest) => decodeHere(file, rect, size);

type Waiting = {
  readonly request: DecodeRequest;
  readonly resolve: (bitmap: ImageBitmap | Promise<ImageBitmap>) => void;
  readonly reject: (cause: unknown) => void;
};

/**
 * A worker that decodes for one export. Where no worker can start, or once it fails, files are
 * decoded on the page instead; a file the worker can't decode is tried on the page too.
 */
export function startDecodeWorker(): FileDecoder {
  let worker: Worker;
  try {
    if (typeof Worker === "undefined") return { decode: decodeHere, stop: () => undefined };
    worker = new Worker(new URL("./decode-worker.ts", import.meta.url), {
      type: "module",
      name: "image-decode",
    });
  } catch {
    return { decode: decodeHere, stop: () => undefined };
  }
  const waiting = new Map<number, Waiting>();
  let nextId = 1;
  let state: "running" | "broken" | "stopped" = "running";

  worker.addEventListener("message", (event: MessageEvent<DecodeResponse>) => {
    const response = event.data;
    const entry = waiting.get(response.id);
    if (entry === undefined) {
      if (response.kind === "done") response.bitmap.close();
      return;
    }
    waiting.delete(response.id);
    entry.resolve(response.kind === "done" ? response.bitmap : onPage(entry.request));
  });
  // The script did not load or threw: the page decodes what was asked and what follows.
  const fail = () => {
    if (state !== "running") return;
    state = "broken";
    worker.terminate();
    for (const entry of waiting.values()) entry.resolve(onPage(entry.request));
    waiting.clear();
  };
  worker.addEventListener("error", fail);
  worker.addEventListener("messageerror", fail);

  return {
    decode: (file, rect, size) => {
      const request: DecodeRequest = { id: nextId++, file, rect, size };
      switch (state) {
        case "broken":
          return onPage(request);
        case "stopped":
          return Promise.reject(new DOMException("The decode was stopped.", "AbortError"));
        case "running":
          return new Promise<ImageBitmap>((resolve, reject) => {
            waiting.set(request.id, { request, resolve, reject });
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a page posts to its own worker; there is no origin to name
            worker.postMessage(request);
          });
        default: {
          const _exhaustive: never = state;
          return _exhaustive;
        }
      }
    },
    stop: (reason = new DOMException("The decode was stopped.", "AbortError")) => {
      if (state === "stopped") return;
      state = "stopped";
      worker.terminate();
      for (const entry of waiting.values()) entry.reject(reason);
      waiting.clear();
    },
  };
}
