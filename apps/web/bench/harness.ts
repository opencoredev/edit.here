/**
 * Browser half of the metadata-leak bench (`metadata-leak.mjs` drives it over CDP). Each case runs
 * one real export path on a fixture and hands back the bytes a user would get.
 */
import {
  createImageDocument,
  createInitialVideoState,
  planVideoExport,
  type ImageExportFormat,
  type VideoDocumentState,
} from "@edit-here/core";
import { exportImage } from "../src/editors/image/export-client";
import { exportImageBlob } from "../src/editors/image/render";
import { decodeImage } from "../src/editors/image/use-image-source";
import { exportVideo } from "../src/editors/video/export-video";
import { probeVideo } from "../src/editors/video/probe";

export type ImagePath = "worker" | "page" | "clipboard";

export type VideoEdit = "trim-copy" | "trim-reencode" | "crop" | "cut-speed" | "webm";

export type CaseResult = {
  readonly base64: string;
  /** What was produced, for the report: a container or an image type, and how it got there. */
  readonly detail: string;
};

async function fixture(name: string): Promise<File> {
  const response = await fetch(`/bench/fixtures/${name}`);
  if (!response.ok) throw new Error(`Fixture ${name}: HTTP ${response.status}`);
  return new File([await response.blob()], name);
}

async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(text);
}

/** The center pixel of an encoded image, as the browser decodes it. */
async function centerPixel(blob: Blob): Promise<readonly number[]> {
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(1, 1);
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("No 2D context.");
  ctx.drawImage(bitmap, -Math.floor(bitmap.width / 2), -Math.floor(bitmap.height / 2));
  bitmap.close();
  return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3));
}

/** What a paste would get: the clipboard's PNG after the image editor's copy wrote it. */
async function throughClipboard(png: Promise<Blob>): Promise<{ blob: Blob; detail: string }> {
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
    const [item] = await navigator.clipboard.read();
    if (item === undefined) throw new Error("empty clipboard");
    return { blob: await item.getType("image/png"), detail: "read back from the clipboard" };
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    return {
      blob: await png,
      detail: `clipboard unavailable (${reason}); scored the PNG handed to it`,
    };
  }
}

async function runImage(args: {
  readonly name: string;
  readonly path: ImagePath;
  readonly format: ImageExportFormat;
}): Promise<CaseResult> {
  const image = await decodeImage(await fixture(args.name));
  const request = {
    source: image.full,
    sourceSize: image.size,
    state: createImageDocument(image.size),
    layers: new Map(),
    format: args.format,
  };
  let blob: Blob;
  let detail: string;
  switch (args.path) {
    case "worker":
      blob = await exportImage(request);
      detail = blob.type;
      break;
    case "page":
      blob = await exportImageBlob(request);
      detail = blob.type;
      break;
    case "clipboard":
      ({ blob, detail } = await throughClipboard(exportImage({ ...request, format: "image/png" })));
      break;
    default: {
      const _exhaustive: never = args.path;
      return _exhaustive;
    }
  }
  const pixel = await centerPixel(blob);
  return {
    base64: await toBase64(blob),
    detail: `${detail}, center pixel rgb(${pixel.join(", ")})`,
  };
}

function keep(start: number, end: number): VideoDocumentState["segments"] {
  return [{ id: "seg-0", start, end, deleted: false }];
}

function editState(edit: VideoEdit, duration: number): VideoDocumentState {
  const state = createInitialVideoState(duration);
  switch (edit) {
    case "trim-copy":
      return { ...state, segments: keep(1, duration) };
    case "trim-reencode":
      return { ...state, segments: keep(0.3, 1.7) };
    case "crop":
      return { ...state, cropEnabled: true, crop: { x: 0.1, y: 0.1, width: 0.6, height: 0.6 } };
    case "cut-speed":
      return {
        ...state,
        speed: 1.5,
        segments: [
          { id: "seg-0", start: 0, end: 0.6, deleted: false },
          { id: "seg-1", start: 0.6, end: 1.2, deleted: true },
          { id: "seg-2", start: 1.2, end: duration, deleted: false },
        ],
      };
    case "webm":
      return { ...state, exportFormat: "webm", segments: keep(0.3, 1.7) };
    default: {
      const _exhaustive: never = edit;
      return _exhaustive;
    }
  }
}

async function runVideo(args: {
  readonly name: string;
  readonly edit: VideoEdit;
}): Promise<CaseResult> {
  const file = await fixture(args.name);
  const probed = await probeVideo(file);
  if (probed.kind !== "ready") throw new Error(probed.message);
  const { probe } = probed;
  const frame = { width: probe.width, height: probe.height };
  const state = editState(args.edit, probe.duration);
  const plan = planVideoExport({ state, frame });
  probe.input.dispose();
  if (plan.kind === "empty") throw new Error("Empty plan.");
  const result = await exportVideo({
    file,
    plan,
    sourceCodec: probe.videoCodec,
    sourceAudio: probe.sourceAudio,
    width: probe.width,
    height: probe.height,
    frameRate: probe.frameRate,
    keyHints: false,
    onProgress: () => undefined,
  });
  const fallback = result.format === plan.format ? "" : ` (fell back from ${plan.format})`;
  return {
    base64: await toBase64(result.blob),
    detail: `${plan.kind} ${result.format}${fallback}`,
  };
}

/** The video editor's Copy frame: the current frame drawn on a canvas and encoded as PNG. */
async function runFrame(args: { readonly name: string }): Promise<CaseResult> {
  const video = document.createElement("video");
  video.muted = true;
  video.src = URL.createObjectURL(await fixture(args.name));
  await new Promise<void>((resolve, reject) => {
    video.addEventListener("loadeddata", () => resolve(), { once: true });
    video.addEventListener("error", () => reject(new Error("The video didn't load.")), {
      once: true,
    });
  });
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext("2d")?.drawImage(video, 0, 0);
  URL.revokeObjectURL(video.src);
  const png = new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob === null ? reject(new Error("PNG encoding failed.")) : resolve(blob)),
      "image/png",
    );
  });
  const { blob, detail } = await throughClipboard(png);
  return { base64: await toBase64(blob), detail };
}

const bench = { runImage, runVideo, runFrame };

declare global {
  interface Window {
    bench?: typeof bench;
  }
}

window.bench = bench;
