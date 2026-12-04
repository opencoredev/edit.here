/**
 * Exports through a worker (`export-worker.ts`) where the browser can render there, and on the
 * page otherwise. Both run the same `exportWithSources` and show the same picture; the worker
 * keeps the page responsive, skips the main thread's idle-time encoding, and alone writes PNGs
 * of a decoded bitmap with the compact encoder (`png-encode.ts`), so such a PNG from the page is
 * larger.
 */
import { untilAborted } from "../../lib/abortable";
import { refuseDecode, startDecodeWorker } from "./decode-client";
import type { ExportRequest, ExportResponse } from "./export-protocol";
import {
  copySource,
  drawsInStrips,
  drawnLayers,
  exportWithSources,
  sourceBitmaps,
  type ExportSource,
  type SourceExportArgs,
} from "./export-source";
import { textFontReady } from "./text-fonts";

type ExportArgs = SourceExportArgs;

function closeBitmaps(sources: readonly ExportSource[]): void {
  for (const bitmap of sourceBitmaps(sources)) bitmap.close();
}

type WorkerState =
  | { readonly kind: "idle" }
  | { readonly kind: "running"; readonly worker: Worker }
  /** It failed to start or to answer; the page exports from now on. */
  | { readonly kind: "broken" };

let state: WorkerState = { kind: "idle" };
let nextId = 1;
/** Each export the worker has yet to answer, by request id. */
const pending = new Map<number, (response: ExportResponse) => void>();
/** Open editors keeping the worker; it stops once none is left and no export is running. */
let holders = 0;
/** Exports handed to the worker and not yet back. */
let running = 0;

function startWorker(): Worker | null {
  switch (state.kind) {
    case "running":
      return state.worker;
    case "broken":
      return null;
    case "idle":
      break;
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
  if (typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined") {
    state = { kind: "broken" };
    return null;
  }
  try {
    const worker = new Worker(new URL("./export-worker.ts", import.meta.url), {
      type: "module",
      name: "image-export",
    });
    worker.addEventListener("message", (event: MessageEvent<ExportResponse>) => {
      const response = event.data;
      const resolve = pending.get(response.id);
      if (resolve === undefined) return;
      pending.delete(response.id);
      resolve(response);
    });
    // The script did not load or threw on start: hand everything to the page.
    const fail = () => {
      // A stopped worker's error can still arrive; it says nothing about the one running now.
      if (state.kind !== "running" || state.worker !== worker) return;
      worker.terminate();
      state = { kind: "broken" };
      for (const [id, resolve] of pending) resolve({ id, kind: "unsupported" });
      pending.clear();
    };
    worker.addEventListener("error", fail);
    worker.addEventListener("messageerror", fail);
    state = { kind: "running", worker };
    return worker;
  } catch {
    state = { kind: "broken" };
    return null;
  }
}

/**
 * Stops a worker mid-export, so a cancelled render stops using the CPU; the next export starts a
 * fresh one. Whatever else it was rendering is done on the page instead.
 */
function stopWorker(worker: Worker): void {
  if (state.kind !== "running" || state.worker !== worker) return;
  worker.terminate();
  state = { kind: "idle" };
  for (const [id, resolve] of pending) resolve({ id, kind: "unsupported" });
  pending.clear();
}

/** Stops a running worker that no open editor keeps and no export waits on. */
function stopWorkerIfUnused(): void {
  if (holders > 0 || running > 0 || state.kind !== "running") return;
  state.worker.terminate();
  state = { kind: "idle" };
}

/** Starts the worker ahead of the first export, so that one doesn't wait for it to load. */
export function warmExportWorker(): void {
  startWorker();
}

/**
 * Keeps the worker while an editor is open. The returned function lets go; once the last editor
 * lets go and no export is pending, the worker stops, with the bitmaps and fonts it holds.
 */
export function holdExportWorker(): () => void {
  holders += 1;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    holders -= 1;
    stopWorkerIfUnused();
  };
}

async function exportInWorker(
  worker: Worker,
  args: ExportArgs,
  signal: AbortSignal,
): Promise<ExportResponse> {
  const id = nextId;
  nextId += 1;
  // Copies, so the editor keeps its own bitmaps; transferring hands these to the worker.
  const strips = drawsInStrips(args);
  const [source, layers] = await untilAborted(
    Promise.all([
      copySource(args.source, strips),
      Promise.all(
        [...args.layers].map(
          async ([assetId, layer]) => [assetId, await copySource(layer, strips)] as const,
        ),
      ),
    ]),
    signal,
    ([lateSource, lateLayers]) => closeBitmaps([lateSource, ...lateLayers.map(([, s]) => s)]),
  );
  const owned = [source, ...layers.map(([, layer]) => layer)];
  // The worker may have failed while the copies were made; then nothing would ever answer.
  if (state.kind !== "running" || state.worker !== worker) {
    closeBitmaps(owned);
    return { id, kind: "unsupported" };
  }
  const request: ExportRequest = {
    id,
    source,
    sourceSize: args.sourceSize,
    state: args.state,
    layers,
    format: args.format,
  };
  const response = new Promise<ExportResponse>((resolve) => pending.set(id, resolve));
  worker.postMessage(request, sourceBitmaps(owned));
  const stop = () => stopWorker(worker);
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await untilAborted(response, signal);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/**
 * Renders the result at full resolution and encodes it, like `exportWithSources`, preferring the
 * worker. Anything the worker can't do (no worker canvas, no worker fonts, a failure) is done on
 * the page instead. The files the page reads are decoded in a worker of their own; if that worker
 * can't start or fails, the export fails rather than decode on the page, where cancelling could
 * not stop it.
 * Once `signal` aborts it rejects with its reason at once, stops both workers, and drops what the
 * page still encodes.
 */
export async function exportImage(
  args: ExportArgs,
  signal: AbortSignal = new AbortController().signal,
): Promise<Blob> {
  signal.throwIfAborted();
  // Layers kept only for undo are neither copied for the worker nor decoded.
  const drawn: ExportArgs = { ...args, layers: drawnLayers(args.state, args.layers) };
  const worker = startWorker();
  if (worker !== null) {
    running += 1;
    try {
      const response = await exportInWorker(worker, drawn, signal);
      if (response.kind === "done") return response.blob;
    } catch (cause) {
      if (signal.aborted) throw cause;
      // Copying the bitmaps failed; the page tries with its own.
    } finally {
      running -= 1;
      stopWorkerIfUnused();
    }
  }
  if (drawn.state.annotations.some((annotation) => annotation.kind === "text")) {
    await untilAborted(textFontReady(), signal);
  }
  // The page can't stop a decode it has started, so files are decoded in a worker cancelling stops.
  const pictures = [drawn.source, ...drawn.layers.values()];
  const decoder = pictures.some((p) => p.kind === "file" || p.file !== undefined)
    ? startDecodeWorker()
    : null;
  const stop = () => decoder?.stop(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await untilAborted(
      exportWithSources(drawn, signal, decoder?.decode ?? refuseDecode),
      signal,
    );
  } finally {
    signal.removeEventListener("abort", stop);
    decoder?.stop();
  }
}
