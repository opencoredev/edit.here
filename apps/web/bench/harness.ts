/**
 * Browser half of the metadata-leak bench (`metadata-leak.mjs` drives it over CDP). Each case runs
 * one real export path on a fixture and hands back every file a user could get from it, with a
 * detail line saying which path actually ran, so the bench can refuse a case that silently took
 * another one.
 */
import {
  createImageDocument,
  createInitialVideoState,
  planVideoExport,
  type ImageExportFormat,
  type VideoDocumentState,
  type VideoExportFormat,
  type VideoExportPlan,
} from "@edit-here/core";
import {
  ALL_FORMATS,
  AudioSampleSink,
  BlobSource,
  EncodedPacketSink,
  Input,
  VideoSampleSink,
} from "mediabunny";
import { exportImage } from "../src/editors/image/export-client";
import type { ExportRequest, ExportResponse } from "../src/editors/image/export-protocol";
import { exportImageBlob } from "../src/editors/image/render";
import { decodeImage } from "../src/editors/image/use-image-source";
import { encodeFramePng, writeFrameToClipboard } from "../src/editors/video/copy-frame";
import { exportVideo } from "../src/editors/video/export-video";
import { probeVideo } from "../src/editors/video/probe";

export type ImagePath = "worker" | "page" | "clipboard";

export type VideoEdit = "trim-copy" | "trim-reencode" | "crop" | "cut-speed" | "webm" | "webm-copy";

export type CaseOutput = { readonly label: string; readonly base64: string };

export type CaseResult = {
  readonly outputs: readonly CaseOutput[];
  /** Which path produced the outputs, for the report and the bench's expectations. */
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

async function output(label: string, blob: Blob): Promise<CaseOutput> {
  return { label, base64: await toBase64(blob) };
}

/** The center pixel of an encoded image, as the browser decodes it. */
async function centerPixel(blob: Blob): Promise<string> {
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(1, 1);
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("No 2D context.");
  ctx.drawImage(bitmap, -Math.floor(bitmap.width / 2), -Math.floor(bitmap.height / 2));
  bitmap.close();
  return `rgb(${Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3)).join(", ")})`;
}

/** What a paste gets after a copy wrote `png`: the clipboard's own PNG, read back. */
async function readClipboardPng(): Promise<Blob> {
  const [item] = await navigator.clipboard.read();
  if (item === undefined) throw new Error("The clipboard is empty after the copy.");
  return item.getType("image/png");
}

/** The image editor's worker, driven over its own protocol so a page fallback can't stand in. */
async function exportInWorker(request: Omit<ExportRequest, "id">): Promise<Blob> {
  const worker = new Worker(new URL("../src/editors/image/export-worker.ts", import.meta.url), {
    type: "module",
    name: "image-export",
  });
  try {
    const response = await new Promise<ExportResponse>((resolve, reject) => {
      worker.addEventListener("message", (event: MessageEvent<ExportResponse>) =>
        resolve(event.data),
      );
      worker.addEventListener("error", () =>
        reject(new Error("The export worker failed to start.")),
      );
      worker.postMessage({ ...request, id: 1 } satisfies ExportRequest, [request.source]);
    });
    switch (response.kind) {
      case "done":
        return response.blob;
      case "unsupported":
        throw new Error("The export worker can't render in this browser.");
      case "failed":
        throw new Error(`The export worker failed: ${response.message}`);
      default: {
        const _exhaustive: never = response;
        return _exhaustive;
      }
    }
  } finally {
    worker.terminate();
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
    layers: new Map<string, ImageBitmap>(),
    format: args.format,
  };
  switch (args.path) {
    case "worker": {
      const blob = await exportInWorker({
        ...request,
        source: await createImageBitmap(image.full),
        layers: [],
      });
      return {
        outputs: [await output("file", blob)],
        detail: `worker ${blob.type}, center ${await centerPixel(blob)}`,
      };
    }
    case "page": {
      const blob = await exportImageBlob(request);
      return {
        outputs: [await output("file", blob)],
        detail: `page ${blob.type}, center ${await centerPixel(blob)}`,
      };
    }
    case "clipboard": {
      // The image editor's Copy: the export as PNG, handed to the clipboard as a promise.
      const png = exportImage({ ...request, format: "image/png" });
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      const pasted = await readClipboardPng();
      return {
        outputs: [await output("written", await png), await output("read back", pasted)],
        detail: `clipboard read back, center ${await centerPixel(pasted)}`,
      };
    }
    default: {
      const _exhaustive: never = args.path;
      return _exhaustive;
    }
  }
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
    case "webm-copy":
      // From 0: Opus has pre-roll, so a copy from mid-file reaches back past the cut and
      // mediabunny re-encodes it instead.
      return { ...state, exportFormat: "webm", segments: keep(0, duration - 0.5) };
    default: {
      const _exhaustive: never = edit;
      return _exhaustive;
    }
  }
}

type TrackKind = "video" | "audio";

/** SHA-256 of every packet of a file's primary video or audio track; empty without that track. */
async function packetHashes(blob: Blob, kind: TrackKind): Promise<string[]> {
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  try {
    const track =
      kind === "video" ? await input.getPrimaryVideoTrack() : await input.getPrimaryAudioTrack();
    if (track === null) return [];
    const hashes: string[] = [];
    for await (const packet of new EncodedPacketSink(track).packets()) {
      const digest = await crypto.subtle.digest("SHA-256", packet.data.slice());
      hashes.push(
        Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(""),
      );
    }
    return hashes;
  } finally {
    input.dispose();
  }
}

/**
 * Copied when most of the output's packets are byte for byte the source's (a copy can differ in
 * the packets the export scrubs), re-encoded when none are.
 */
async function strategy(source: Blob, out: Blob, kind: TrackKind): Promise<string> {
  const [before, after] = await Promise.all([packetHashes(source, kind), packetHashes(out, kind)]);
  if (after.length === 0) return "none";
  const known = new Set(before);
  const shared = after.filter((hash) => known.has(hash)).length;
  if (shared === 0) return "reencode";
  return shared >= after.length / 2 ? "copy" : `mixed (${shared}/${after.length} copied)`;
}

/** Decodes every frame and audio sample of an export, so a scrub that broke the stream fails. */
async function decodeAll(blob: Blob): Promise<string> {
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (video === null) throw new Error("The export has no video track.");
    let frames = 0;
    for await (const sample of new VideoSampleSink(video).samples()) {
      frames += 1;
      sample.close();
    }
    if (frames === 0) throw new Error("No video frame decodes.");
    const audio = await input.getPrimaryAudioTrack();
    let chunks = 0;
    if (audio !== null) {
      for await (const sample of new AudioSampleSink(audio).samples()) {
        chunks += 1;
        sample.close();
      }
      if (chunks === 0) throw new Error("No audio decodes.");
    }
    return `${frames} frames, ${chunks} audio chunks`;
  } finally {
    input.dispose();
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
  const plan = planVideoExport({ state: editState(args.edit, probe.duration), frame });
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
    frames: probe.frames,
    keyHints: false,
    onProgress: () => undefined,
    signal: new AbortController().signal,
  });
  const [video, audio, decoded] = await Promise.all([
    strategy(file, result.blob, "video"),
    strategy(file, result.blob, "audio"),
    decodeAll(result.blob),
  ]);
  const fallback = result.format === plan.format ? "" : ` (fell back from ${plan.format})`;
  return {
    outputs: [await output("file", result.blob)],
    detail: `video ${video} audio ${audio} ${result.format}${fallback}, decoded ${decoded}`,
  };
}

/** The video editor's Copy frame, through its own encoder and clipboard writer. */
async function runFrame(args: { readonly name: string }): Promise<CaseResult> {
  const video = document.createElement("video");
  video.muted = true;
  const url = URL.createObjectURL(await fixture(args.name));
  video.src = url;
  try {
    await new Promise<void>((resolve, reject) => {
      video.addEventListener("loadeddata", () => resolve(), { once: true });
      video.addEventListener("error", () => reject(new Error("The video didn't load.")), {
        once: true,
      });
    });
    const png = encodeFramePng(video, createInitialVideoState(video.duration));
    if (png === null) throw new Error("No 2D canvas.");
    await writeFrameToClipboard({
      png,
      clipboard: navigator.clipboard,
      toItem: (data) => new ClipboardItem({ "image/png": data }),
      fallback: { label: "Download PNG", run: async () => undefined },
      signal: new AbortController().signal,
      onHandOff: () => undefined,
      onStatus: () => undefined,
    });
    const pasted = await readClipboardPng();
    return {
      outputs: [await output("written", await png), await output("read back", pasted)],
      detail: "clipboard read back",
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** The color profiles this browser writes into a blank canvas's JPEG and WebP, page and worker. */
async function referenceProfiles(): Promise<readonly CaseOutput[]> {
  const formats = ["image/jpeg", "image/webp", "image/png"] as const;
  const page = document.createElement("canvas");
  page.width = 8;
  page.height = 8;
  page.getContext("2d")?.fillRect(0, 0, 8, 8);
  const offscreen = new OffscreenCanvas(8, 8);
  offscreen.getContext("2d")?.fillRect(0, 0, 8, 8);
  const blobs = await Promise.all(
    formats.flatMap((type) => [
      new Promise<Blob>((resolve, reject) =>
        page.toBlob(
          (blob) => (blob === null ? reject(new Error(`No ${type}.`)) : resolve(blob)),
          type,
        ),
      ),
      offscreen.convertToBlob({ type }),
    ]),
  );
  return Promise.all(blobs.map((blob, index) => output(`reference ${index}`, blob)));
}

/** Source frames [first, end) of one clip, played at `speed`. */
export type SmartClip = readonly [first: number, end: number, speed: number];

export type SmartResult = CaseResult & {
  /** Output video packets that are byte for byte a source packet. */
  readonly copied: number;
  readonly packets: number;
  readonly milliseconds: number;
  /** The clips in source seconds, as exported. */
  readonly ranges: readonly { readonly start: number; readonly end: number; readonly speed: number }[];
};

/** Exports clips of a fixture, planned like the editor plans them, and counts the copied packets. */
async function runSmart(args: {
  readonly name: string;
  readonly clips: readonly SmartClip[];
  readonly format: VideoExportFormat;
}): Promise<SmartResult> {
  const file = await fixture(args.name);
  const probed = await probeVideo(file);
  if (probed.kind !== "ready") throw new Error(probed.message);
  const { probe } = probed;
  probe.input.dispose();
  const timeOf = (frame: number) => probe.frames.starts[frame] ?? probe.frames.end;
  const ranges = args.clips.map(([first, end, speed]) => ({
    start: timeOf(first),
    end: timeOf(end),
    speed,
    volume: 1,
    muted: false,
  }));
  const [head, ...rest] = ranges;
  if (head === undefined) throw new Error("No clips.");
  const settings = {
    muted: false,
    format: args.format,
    outputDuration: ranges.reduce((sum, r) => sum + (r.end - r.start) / r.speed, 0),
    rotation: 0,
    flipX: false,
    fadeIn: 0,
    fadeOut: 0,
  } as const;
  const plan: Exclude<VideoExportPlan, { kind: "empty" }> =
    rest.length === 0 && head.speed === 1
      ? { ...settings, kind: "trim", range: head }
      : {
          ...settings,
          kind: "reencode",
          ranges: [head, ...rest],
          crop: null,
          outputWidth: probe.width,
          outputHeight: probe.height,
        };
  const started = performance.now();
  const result = await exportVideo({
    file,
    plan,
    sourceCodec: probe.videoCodec,
    sourceAudio: probe.sourceAudio,
    width: probe.width,
    height: probe.height,
    frameRate: probe.frameRate,
    frames: probe.frames,
    keyHints: false,
    onProgress: () => undefined,
    signal: new AbortController().signal,
  });
  const milliseconds = performance.now() - started;
  const [before, after, decoded] = await Promise.all([
    packetHashes(file, "video"),
    packetHashes(result.blob, "video"),
    decodeAll(result.blob),
  ]);
  const known = new Set(before);
  const copied = after.filter((hash) => known.has(hash)).length;
  return {
    outputs: [await output("file", result.blob)],
    detail: `${result.format}, copied ${copied}/${after.length} packets, decoded ${decoded}`,
    copied,
    packets: after.length,
    milliseconds,
    ranges: ranges.map(({ start, end, speed }) => ({ start, end, speed })),
  };
}

const bench = { runImage, runVideo, runFrame, runSmart, referenceProfiles };

declare global {
  interface Window {
    bench?: typeof bench;
  }
}

window.bench = bench;
