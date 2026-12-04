/**
 * Decodes filmstrip thumbnails with mediabunny. Runs in the filmstrip worker, or on the main
 * thread when workers can't (the same code either way, so tiles look the same).
 */
import { filmstripTimestamps } from "@edit-here/core";
import { VideoSampleSink, type InputVideoTrack, type VideoSample } from "mediabunny";
import type { FilmstripRequest } from "./filmstrip-protocol";

export type FilmstripJob = Omit<FilmstripRequest, "kind" | "id" | "file"> & {
  readonly track: InputVideoTrack;
};

type Rect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

function tileContext(
  width: number,
  height: number,
): OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null {
  if (typeof OffscreenCanvas !== "undefined") {
    return new OffscreenCanvas(width, height).getContext("2d");
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas.getContext("2d");
}

/**
 * The centered part of the frame's visible pixels that covers a `width`×`height` tile, on even
 * coordinates so every chroma layout can copy it.
 */
function coverRect(frame: VideoFrame, width: number, height: number): Rect {
  const visible = frame.visibleRect ?? {
    x: 0,
    y: 0,
    width: frame.codedWidth,
    height: frame.codedHeight,
  };
  const scale = Math.max(width / frame.displayWidth, height / frame.displayHeight);
  const even = (value: number) => Math.floor(value / 2) * 2;
  const cropWidth = Math.max(
    2,
    even(Math.min(visible.width, (width / scale) * (visible.width / frame.displayWidth))),
  );
  const cropHeight = Math.max(
    2,
    even(Math.min(visible.height, (height / scale) * (visible.height / frame.displayHeight))),
  );
  return {
    x: visible.x + even((visible.width - cropWidth) / 2),
    y: visible.y + even((visible.height - cropHeight) / 2),
    width: cropWidth,
    height: cropHeight,
  };
}

/**
 * Scales the covering part of a frame to `width`×`height`, or null where this browser can't
 * convert it. Chrome keeps a full-size RGBA copy of every frame drawn to a canvas or turned into an
 * image bitmap in its image cache, hundreds of megabytes over a 4K strip, so the frame's pixels are
 * converted into one reused buffer instead. A `copyTo` that ignores the format option copies the
 * native planes, so the result counts only when it lays out one packed RGBA plane.
 */
async function scaleFrame(
  frame: VideoFrame,
  width: number,
  height: number,
  pixels: { buffer: Uint8ClampedArray<ArrayBuffer> | null },
): Promise<ImageBitmap | null> {
  // A packed RGBX frame copies with the same layout whether or not the format was honored, and
  // its padding bytes would read as transparent alpha.
  if (frame.format === "RGBX" || frame.format === "BGRA" || frame.format === "BGRX") return null;
  const rect = coverRect(frame, width, height);
  const size = rect.width * rect.height * 4;
  if (pixels.buffer === null || pixels.buffer.length !== size) {
    pixels.buffer = new Uint8ClampedArray(size);
  }
  let layout: PlaneLayout[];
  try {
    layout = await frame.copyTo(pixels.buffer, { rect, format: "RGBA", colorSpace: "srgb" });
  } catch {
    return null;
  }
  const [plane] = layout;
  if (layout.length !== 1 || plane?.offset !== 0 || plane.stride !== rect.width * 4) return null;
  return createImageBitmap(new ImageData(pixels.buffer, rect.width, rect.height), {
    resizeWidth: width,
    resizeHeight: height,
    resizeQuality: "high",
  });
}

/** A `width`×`height` tile of the sample, cropped to cover it, with its rotation and flip. */
async function tileFromSample(
  sample: VideoSample,
  width: number,
  height: number,
  pixels: { buffer: Uint8ClampedArray<ArrayBuffer> | null },
): Promise<ImageBitmap> {
  const turned = sample.rotation % 180 !== 0;
  const scaledWidth = turned ? height : width;
  const scaledHeight = turned ? width : height;
  const frame = sample.toVideoFrame();
  let scaled: ImageBitmap | null;
  try {
    scaled = await scaleFrame(frame, scaledWidth, scaledHeight, pixels);
  } finally {
    frame.close();
  }
  if (scaled !== null && sample.rotation === 0 && !sample.flip) return scaled;
  const context = tileContext(width, height);
  if (context === null) {
    scaled?.close();
    throw new Error("No 2D context for a filmstrip tile.");
  }
  if (scaled === null) {
    // The cover drawing `CanvasSink` uses, which applies the rotation and flip itself.
    sample.drawWithFit(context, { fit: "cover" });
    return createImageBitmap(context.canvas);
  }
  try {
    context.translate(width / 2, height / 2);
    if (sample.flip) context.scale(-1, 1);
    context.rotate((sample.rotation * Math.PI) / 180);
    context.drawImage(scaled, -scaledWidth / 2, -scaledHeight / 2);
    return await createImageBitmap(context.canvas);
  } finally {
    scaled.close();
  }
}

/**
 * Calls `onTile` with each of `count` evenly spaced thumbnails as it decodes, in order. Stops
 * early once `isCancelled` says so; `onTile` owns the bitmaps it receives.
 */
export async function decodeFilmstrip(
  job: FilmstripJob,
  onTile: (index: number, bitmap: ImageBitmap) => void,
  isCancelled: () => boolean,
): Promise<void> {
  const sink = new VideoSampleSink(job.track);
  const width = Math.round(job.tileWidth);
  const height = Math.round(job.tileHeight);
  const timestamps = filmstripTimestamps({ duration: job.duration, count: job.count });
  const pixels: { buffer: Uint8ClampedArray<ArrayBuffer> | null } = { buffer: null };
  let index = 0;
  for await (const sample of sink.samplesAtTimestamps(timestamps)) {
    const tileIndex = index++;
    if (sample === null) continue;
    let bitmap: ImageBitmap;
    try {
      if (isCancelled()) return;
      bitmap = await tileFromSample(sample, width, height, pixels);
    } finally {
      sample.close();
    }
    if (isCancelled()) {
      bitmap.close();
      return;
    }
    onTile(tileIndex, bitmap);
  }
}
