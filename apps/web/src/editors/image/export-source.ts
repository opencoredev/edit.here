/**
 * What an image export reads its pixels from. A JPEG or PNG whose header the editor read is
 * decoded again from the file, whole when it is small and in regions when it is large, so no
 * page or worker ever holds a large photo at full size for longer than an export needs. Pictures
 * only libheif decodes stay as the bitmap it made.
 */
import {
  affineAxisScales,
  affineRectBounds,
  composeAffine,
  exifOrientation,
  isImageLayer,
  layerPictureToSource,
  orientationMatrix,
  sourceToContentAffine,
  type Affine,
  type ImageDocumentState,
  type ImageExportFormat,
  type ImageSize,
  type PixelRect,
} from "@edit-here/core";
import { headerSize, withoutOrientation, type ImageHeader } from "../../lib/image-header";
import { decodeHere, type Decode } from "./decode";
import { context2d, createCanvas, exportImageBlob, layoutForState } from "./render";
import { exportImageStrips, isStripFormat } from "./strip-export";

/** The file itself, which the browser decodes. */
export type FileSource = {
  readonly kind: "file";
  readonly file: Blob;
  readonly header: ImageHeader;
};

export type ExportSource =
  | FileSource
  | {
      readonly kind: "bitmap";
      /** Pixels already decoded and oriented. */
      readonly bitmap: ImageBitmap;
      /**
       * The JPEG or PNG they were decoded from, in a browser that limits canvases: an export in
       * strips reads it a region at a time instead, so no full-size copy is made for it.
       */
      readonly file?: FileSource | undefined;
    };

/** Whether an export of these pictures draws in strips: a picture is a file and the format streams. */
export function drawsInStrips(args: {
  readonly source: ExportSource;
  readonly layers: ReadonlyMap<string, ExportSource>;
  readonly format: ImageExportFormat;
}): boolean {
  const files = [args.source, ...args.layers.values()].some((picture) => picture.kind === "file");
  return files && isStripFormat(args.format);
}

/** What an export in strips reads of a picture: its file when it has one. */
function stripSource(source: ExportSource): ExportSource {
  return source.kind === "bitmap" && source.file !== undefined ? source.file : source;
}

/**
 * A source another owner can take: a bitmap is copied, so the caller keeps its own; a file is
 * shared, and so is a bitmap's file when the export draws in strips.
 */
export async function copySource(source: ExportSource, strips = false): Promise<ExportSource> {
  if (strips) source = stripSource(source);
  switch (source.kind) {
    case "bitmap":
      return { kind: "bitmap", bitmap: await createImageBitmap(source.bitmap) };
    case "file":
      return source;
    default: {
      const _exhaustive: never = source;
      return _exhaustive;
    }
  }
}

/**
 * The layers an annotation in state draws. The others are kept only so undo can bring a layer
 * back, so an export neither copies nor decodes them.
 */
export function drawnLayers<T>(
  state: Pick<ImageDocumentState, "annotations">,
  layers: ReadonlyMap<string, T>,
): ReadonlyMap<string, T> {
  const drawn = new Map<string, T>();
  for (const annotation of state.annotations) {
    if (!isImageLayer(annotation)) continue;
    const layer = layers.get(annotation.assetId);
    if (layer !== undefined) drawn.set(annotation.assetId, layer);
  }
  return drawn;
}

/** A decoded picture and how to let it go. */
export type OpenedImage = { readonly image: ImageBitmap; readonly close: () => void };

/**
 * Some stored pixels: `image`'s width by height pixels from (sx, sy) on hold the region asked
 * for, fewer than the region's own when it was read scaled down.
 */
export type SourcePiece = {
  readonly image: CanvasImageSource;
  readonly sx: number;
  readonly sy: number;
  readonly width: number;
  readonly height: number;
  readonly close: () => void;
};

/** A source read a region at a time, in stored pixels (before any EXIF orientation). */
export type SourceRegions = {
  readonly stored: ImageSize;
  /** The picture as the browser decodes it, oriented. */
  readonly size: ImageSize;
  /** Stored pixels to source pixels: the picture as the browser decodes it. */
  readonly toSource: Affine;
  /**
   * Reads rect, scaled down to size when that is smaller. A decoded bitmap gives its own pixels
   * at full size, since they are held already.
   */
  readonly read: (rect: PixelRect, size?: ImageSize) => Promise<SourcePiece>;
};

/** The whole picture, oriented, as the browser decodes it. */
export async function openWhole(
  source: ExportSource,
  decode: Decode = decodeHere,
): Promise<OpenedImage> {
  switch (source.kind) {
    case "file": {
      const image = await decode(source.file);
      return { image, close: () => image.close() };
    }
    case "bitmap":
      return { image: source.bitmap, close: () => undefined };
    default: {
      const _exhaustive: never = source;
      return _exhaustive;
    }
  }
}

function isSmaller(size: ImageSize | undefined, rect: PixelRect): size is ImageSize {
  return size !== undefined && (size.width < rect.width || size.height < rect.height);
}

export function sourceRegions(source: ExportSource, decode: Decode = decodeHere): SourceRegions {
  switch (source.kind) {
    case "file": {
      // Chrome decodes a region of an EXIF-turned JPEG from the wrong pixels, so regions come
      // from a copy that says it isn't turned, and are turned here instead.
      const { header } = source;
      const unturned = withoutOrientation(source.file, header);
      return {
        stored: header.stored,
        size: headerSize(header),
        toSource: orientationMatrix(exifOrientation(header.orientation), header.stored),
        read: async (rect, size) => {
          const image = isSmaller(size, rect)
            ? await decode(unturned, rect, {
                width: Math.min(rect.width, size.width),
                height: Math.min(rect.height, size.height),
              })
            : await decode(unturned, rect);
          return {
            image,
            sx: 0,
            sy: 0,
            width: image.width,
            height: image.height,
            close: () => image.close(),
          };
        },
      };
    }
    case "bitmap": {
      const { bitmap } = source;
      const size = { width: bitmap.width, height: bitmap.height };
      return {
        stored: size,
        size,
        toSource: [1, 0, 0, 1, 0, 0],
        read: async (rect) => ({
          image: bitmap,
          sx: rect.x,
          sy: rect.y,
          width: rect.width,
          height: rect.height,
          close: () => undefined,
        }),
      };
    }
    default: {
      const _exhaustive: never = source;
      return _exhaustive;
    }
  }
}

/** The bitmaps among `sources`, which a worker message transfers and its receiver closes. */
export function sourceBitmaps(sources: readonly ExportSource[]): ImageBitmap[] {
  return sources.flatMap((source) => (source.kind === "bitmap" ? [source.bitmap] : []));
}

/**
 * A layer's file decoded whole at scale of its size and oriented, so a large picture drawn small
 * holds about the pixels it is drawn at. Once `signal` aborts, a decoded picture is not turned.
 */
async function openScaled(
  source: Extract<ExportSource, { kind: "file" }>,
  scale: number,
  signal: AbortSignal | undefined,
  decode: Decode,
): Promise<OpenedImage> {
  const { header } = source;
  // Turned here rather than by the browser, which may apply the resize before or after turning.
  const image = await decode(withoutOrientation(source.file, header), undefined, {
    width: Math.max(1, Math.round(header.stored.width * scale)),
    height: Math.max(1, Math.round(header.stored.height * scale)),
  });
  const orientation = exifOrientation(header.orientation);
  if (orientation.rotation === 0 && !orientation.flipX) {
    return { image, close: () => image.close() };
  }
  try {
    signal?.throwIfAborted();
    const size = { width: image.width, height: image.height };
    const turn = orientationMatrix(orientation, size);
    const turned = affineRectBounds(turn, { x: 0, y: 0, ...size });
    const canvas = createCanvas(turned.width, turned.height);
    try {
      const ctx = context2d(canvas);
      ctx.setTransform(...turn);
      ctx.drawImage(image, 0, 0);
      const oriented = await createImageBitmap(canvas);
      return { image: oriented, close: () => oriented.close() };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    image.close();
  }
}

/** An export's arguments, with its pictures as sources. */
export type SourceExportArgs = {
  readonly source: ExportSource;
  readonly sourceSize: ImageSize;
  readonly state: ImageDocumentState;
  readonly layers: ReadonlyMap<string, ExportSource>;
  readonly format: ImageExportFormat;
};

/**
 * The largest scale each layer file is drawn at in a full-size render, by asset id, per pixel of
 * its picture as decoded. Decoded bitmaps are drawn as they are, so they have none.
 */
function fileScales(args: {
  readonly sourceSize: ImageSize;
  readonly state: ImageDocumentState;
  readonly layers: ReadonlyMap<string, ExportSource>;
}): ReadonlyMap<string, number> {
  const { sourceSize, state } = args;
  const scales = new Map<string, number>();
  if (![...args.layers.values()].some((layer) => layer.kind === "file")) return scales;
  const layout = layoutForState({ sourceSize, state });
  const toContent = sourceToContentAffine({ layout, geometry: state, sourceSize });
  for (const annotation of state.annotations) {
    if (!isImageLayer(annotation)) continue;
    const layer = args.layers.get(annotation.assetId);
    if (layer?.kind !== "file") continue;
    const picture = sourceRegions(layer).size;
    const toCanvas = composeAffine(
      toContent,
      layerPictureToSource({ layer: annotation, picture, sourceSize }),
    );
    const axes = affineAxisScales(toCanvas);
    const scale = Math.max(axes.x, axes.y);
    scales.set(annotation.assetId, Math.max(scale, scales.get(annotation.assetId) ?? 0));
  }
  return scales;
}

/**
 * Renders the result at full resolution and encodes it. When the base image or a drawn layer is
 * a file and the format streams, the result is drawn in strips (`strip-export.ts`), reading every
 * picture, or the file a bitmap was decoded from, a region at a time.
 * Otherwise the base is decoded whole for `exportImageBlob`, and a layer's file no larger than
 * it is drawn. Only drawn layers are read; once `signal` aborts, no further picture is decoded,
 * and everything decoded here is let go. Files are decoded with `decode`.
 */
export async function exportWithSources(
  args: SourceExportArgs,
  signal?: AbortSignal,
  decode: Decode = decodeHere,
): Promise<Blob> {
  const { source, sourceSize, state, format } = args;
  const layers = drawnLayers(state, args.layers);
  if (drawsInStrips({ source, layers, format }) && isStripFormat(format)) {
    return exportImageStrips({
      regions: sourceRegions(stripSource(source), decode),
      sourceSize,
      state,
      layers: new Map(
        [...layers].map(([assetId, layer]) => [assetId, sourceRegions(stripSource(layer), decode)]),
      ),
      format,
      signal,
    });
  }
  const opened: OpenedImage[] = [];
  try {
    const scales = fileScales({ sourceSize, state, layers });
    const decoded = new Map<string, ImageBitmap>();
    for (const [assetId, layer] of layers) {
      signal?.throwIfAborted();
      const scale = scales.get(assetId) ?? 1;
      const picture =
        layer.kind === "file" && scale < 1
          ? await openScaled(layer, scale, signal, decode)
          : await openWhole(layer, decode);
      opened.push(picture);
      decoded.set(assetId, picture.image);
    }
    signal?.throwIfAborted();
    const base = await openWhole(source, decode);
    opened.push(base);
    signal?.throwIfAborted();
    return await exportImageBlob({
      source: base.image,
      sourceSize,
      state,
      layers: decoded,
      format,
    });
  } finally {
    for (const picture of opened) picture.close();
  }
}
