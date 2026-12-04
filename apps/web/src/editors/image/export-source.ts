/**
 * What an image export reads its pixels from. A JPEG or PNG whose header the editor read is
 * decoded again from the file, whole when it is small and in regions when it is large, so no
 * page or worker ever holds a large photo at full size for longer than an export needs. Pictures
 * only libheif decodes stay as the bitmap it made.
 */
import {
  exifOrientation,
  orientationMatrix,
  type Affine,
  type ImageDocumentState,
  type ImageExportFormat,
  type ImageSize,
  type PixelRect,
} from "@edit-here/core";
import { withoutOrientation, type ImageHeader } from "../../lib/image-header";
import { exportImageBlob } from "./render";
import { exportImageStrips, isStripFormat } from "./strip-export";

export type ExportSource =
  /** The file itself, which the browser decodes. */
  | { readonly kind: "file"; readonly file: Blob; readonly header: ImageHeader }
  /** Pixels already decoded and oriented. */
  | { readonly kind: "bitmap"; readonly bitmap: ImageBitmap };

/** A source another owner can take: a bitmap is copied, so the caller keeps its own; a file is shared. */
export async function copySource(source: ExportSource): Promise<ExportSource> {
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

/** A decoded picture and how to let it go. */
export type OpenedImage = { readonly image: ImageBitmap; readonly close: () => void };

/** Some stored pixels: `image`'s pixels from (sx, sy) on are the region asked for. */
export type SourcePiece = {
  readonly image: CanvasImageSource;
  readonly sx: number;
  readonly sy: number;
  readonly close: () => void;
};

/** A source read a region at a time, in stored pixels (before any EXIF orientation). */
export type SourceRegions = {
  readonly stored: ImageSize;
  /** Stored pixels to source pixels: the picture as the browser decodes it. */
  readonly toSource: Affine;
  readonly read: (rect: PixelRect) => Promise<SourcePiece>;
};

/** The whole picture, oriented, as the browser decodes it. */
export async function openWhole(source: ExportSource): Promise<OpenedImage> {
  switch (source.kind) {
    case "file": {
      const image = await createImageBitmap(source.file);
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

export function sourceRegions(source: ExportSource): SourceRegions {
  switch (source.kind) {
    case "file": {
      // Chrome decodes a region of an EXIF-turned JPEG from the wrong pixels, so regions come
      // from a copy that says it isn't turned, and are turned here instead.
      const { header } = source;
      const unturned = withoutOrientation(source.file, header);
      return {
        stored: header.stored,
        toSource: orientationMatrix(exifOrientation(header.orientation), header.stored),
        read: async (rect) => {
          const image = await createImageBitmap(unturned, rect.x, rect.y, rect.width, rect.height);
          return { image, sx: 0, sy: 0, close: () => image.close() };
        },
      };
    }
    case "bitmap": {
      const { bitmap } = source;
      return {
        stored: { width: bitmap.width, height: bitmap.height },
        toSource: [1, 0, 0, 1, 0, 0],
        read: async (rect) => ({ image: bitmap, sx: rect.x, sy: rect.y, close: () => undefined }),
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

/** An export's arguments, with its pictures as sources. */
export type SourceExportArgs = {
  readonly source: ExportSource;
  readonly sourceSize: ImageSize;
  readonly state: ImageDocumentState;
  readonly layers: ReadonlyMap<string, ExportSource>;
  readonly format: ImageExportFormat;
};

/**
 * Renders the result at full resolution and encodes it. A file base image is drawn in strips
 * (`strip-export.ts`) when its format streams; otherwise the base is decoded whole for
 * `exportImageBlob`. Image layers are decoded whole, and everything decoded here is let go.
 */
export async function exportWithSources(
  args: SourceExportArgs,
  signal?: AbortSignal,
): Promise<Blob> {
  const opened: OpenedImage[] = [];
  try {
    const layers = new Map<string, ImageBitmap>();
    // Assets kept only so undo can bring a layer back aren't drawn, so they aren't decoded.
    const drawn = new Set(
      args.state.annotations.flatMap((annotation) =>
        annotation.kind === "image" ? [annotation.assetId] : [],
      ),
    );
    for (const [assetId, layer] of args.layers) {
      if (!drawn.has(assetId)) continue;
      const picture = await openWhole(layer);
      opened.push(picture);
      layers.set(assetId, picture.image);
    }
    const { source, sourceSize, state, format } = args;
    if (source.kind === "file" && isStripFormat(format)) {
      const regions = sourceRegions(source);
      return await exportImageStrips({ regions, sourceSize, state, layers, format, signal });
    }
    const base = await openWhole(source);
    opened.push(base);
    return await exportImageBlob({ source: base.image, sourceSize, state, layers, format });
  } finally {
    for (const picture of opened) picture.close();
  }
}
