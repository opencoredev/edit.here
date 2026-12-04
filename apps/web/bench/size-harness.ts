/**
 * Browser half of the size bench (size.mjs drives it over CDP). Each case opens a fixture, applies
 * an edit, and exports it through the editor's own export path (the worker, with the page as its
 * fallback), several times, handing back the file and how long each export took.
 */
import {
  createImageDocument,
  type FrameConfig,
  type ImageDocumentState,
  type ImageExportFormat,
} from "@edit-here/core";
import { exportImage } from "../src/editors/image/export-client";
import type { ExportSource } from "../src/editors/image/export-source";
import * as imageSource from "../src/editors/image/use-image-source";

/** What main's decodeImage returns; the timing bench runs this harness against main too. */
type MainDecodedImage = { readonly full: ImageBitmap; readonly preview: ImageBitmap };

export type SizeCase = {
  readonly fixture: string;
  readonly format: ImageExportFormat;
  readonly edit: Partial<Omit<ImageDocumentState, "frame">> & {
    readonly frame?: Partial<FrameConfig>;
  };
};

export type SizeResult = {
  readonly base64: string;
  readonly type: string;
  /** Milliseconds per export, warm-up excluded. */
  readonly times: readonly number[];
  /** Whether every export of the case wrote the same bytes. */
  readonly stable: boolean;
};

async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(text);
}

async function run(spec: SizeCase, runs: number): Promise<SizeResult> {
  const response = await fetch("/bench/fixtures/size/" + spec.fixture);
  if (!response.ok) throw new Error("Fixture " + spec.fixture + ": HTTP " + response.status);
  const image = await imageSource.decodeImage(await response.blob());
  const main = "source" in image ? null : (image as unknown as MainDecodedImage);
  const base = createImageDocument(image.size);
  const state: ImageDocumentState = {
    ...base,
    ...spec.edit,
    frame: { ...base.frame, ...spec.edit.frame },
    exportFormat: spec.format,
  };
  const args = {
    source: main === null ? image.source : (main.full as unknown as ExportSource),
    sourceSize: image.size,
    state,
    layers: new Map<string, ExportSource>(),
    format: spec.format,
  };
  try {
    const first = await toBase64(await exportImage(args));
    const times: number[] = [];
    let stable = true;
    let last: Blob | null = null;
    for (let i = 0; i < runs; i++) {
      const start = performance.now();
      const blob = await exportImage(args);
      times.push(performance.now() - start);
      last = blob;
      if ((await toBase64(blob)) !== first) stable = false;
    }
    if (last === null) throw new Error("No timed run.");
    return { base64: first, type: last.type, times, stable };
  } finally {
    if (main === null) imageSource.closeDecodedImage(image);
    else {
      main.full.close();
      if (main.preview !== main.full) main.preview.close();
    }
  }
}

/** A file decoded by this browser to RGBA, alpha not premultiplied, no color conversion. */
async function decode(base64: string): Promise<{ width: number; height: number; base64: string }> {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes]), {
    premultiplyAlpha: "none",
    colorSpaceConversion: "none",
  });
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("No 2D context.");
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  return {
    width: canvas.width,
    height: canvas.height,
    base64: await toBase64(new Blob([data])),
  };
}

declare global {
  interface Window {
    sizeBench?: { run: typeof run; decode: typeof decode };
  }
}

window.sizeBench = { run, decode };
