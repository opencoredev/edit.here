/**
 * Pixel layout for rendering and exporting an edited image: crop in pixels, output canvas
 * size, frame padding, corner radius, shadow and the background to paint.
 *
 * The composition is the base image plus any image layers beside it. Without outlying layers
 * it is exactly the cropped base image, and the layout is what it has always been.
 */
import { clamp, frameBackground } from "../operations";
import type { CanvasBackground } from "./background";
import type { FrameConfig, ImageExportFormat, NormalizedRect } from "../types";
import { orientedSize, type ImageGeometry, type ImageSize } from "./geometry";
import type { CompositionPiece } from "./layers";

export type PixelRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

/** A move in whole pixels. */
export type PixelOffset = { readonly x: number; readonly y: number };

export type ShadowLayer = {
  readonly blur: number;
  readonly offsetY: number;
  /** 0..1 alpha of the black shadow. */
  readonly opacity: number;
};

/** A soft ambient lift plus a tight contact shadow under the image, painted in that order. */
export type FrameShadow = { readonly ambient: ShadowLayer; readonly contact: ShadowLayer };

/** A rounded rect in output pixels. */
export type RoundedRect = { readonly rect: PixelRect; readonly radius: number };

export type ImageLayout = {
  /** The oriented image at full resolution. */
  readonly oriented: ImageSize;
  /** Crop in oriented full-resolution pixels. */
  readonly cropPixels: PixelRect;
  /** Output canvas size at the requested scale. */
  readonly output: ImageSize;
  /** Where the cropped base image lands on the output canvas. */
  readonly image: PixelRect;
  /** Where the whole composition (base plus layers) lands; equals `image` without layers beside it. */
  readonly content: PixelRect;
  /** Corner radius the composition is clipped to. 0 when layers reach past the base image. */
  readonly radius: number;
  /** Corner radius of the base image inside an expanded composition; 0 otherwise. */
  readonly baseRadius: number;
  readonly shadow: FrameShadow | null;
  /** The shapes that cast the shadow, in output pixels. */
  readonly shadowShapes: readonly RoundedRect[];
  /** Width in output pixels of the light inner edge on a framed image; 0 for none. */
  readonly hairline: number;
};

/** The base image's rect inside the composition canvas (`content`-sized, origin at its corner). */
export function baseRectInContent(layout: ImageLayout): PixelRect {
  return {
    x: layout.image.x - layout.content.x,
    y: layout.image.y - layout.content.y,
    width: layout.image.width,
    height: layout.image.height,
  };
}

function sameSize(a: ImageSize, b: ImageSize): boolean {
  return a.width === b.width && a.height === b.height;
}

function samePixelRect(a: PixelRect, b: PixelRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function sameShadowLayer(a: ShadowLayer, b: ShadowLayer): boolean {
  return a.blur === b.blur && a.offsetY === b.offsetY && a.opacity === b.opacity;
}

function sameShadow(a: FrameShadow | null, b: FrameShadow | null): boolean {
  if (a === null || b === null) return a === b;
  return sameShadowLayer(a.ambient, b.ambient) && sameShadowLayer(a.contact, b.contact);
}

/**
 * True when two layouts place every pixel the same. A drag that moves a drawing recomputes the
 * layout without changing it, and a cache keyed on the layout can keep its pixels.
 */
export function imageLayoutsEqual(a: ImageLayout, b: ImageLayout): boolean {
  if (a === b) return true;
  return (
    sameSize(a.oriented, b.oriented) &&
    samePixelRect(a.cropPixels, b.cropPixels) &&
    sameSize(a.output, b.output) &&
    samePixelRect(a.image, b.image) &&
    samePixelRect(a.content, b.content) &&
    a.radius === b.radius &&
    a.baseRadius === b.baseRadius &&
    a.hairline === b.hairline &&
    sameShadow(a.shadow, b.shadow) &&
    a.shadowShapes.length === b.shadowShapes.length &&
    a.shadowShapes.every((shape, index) => {
      const other = b.shadowShapes[index];
      return (
        other !== undefined &&
        shape.radius === other.radius &&
        samePixelRect(shape.rect, other.rect)
      );
    })
  );
}

/**
 * How far the base image moves on the composition canvas from layout `from` to `to`, when it
 * is drawn the same in both (same crop, size and corner radius) and only the composition around
 * it changed, as when a layer is dragged past the edge. Null when the base image itself differs.
 */
export function baseImageShift(from: ImageLayout, to: ImageLayout): PixelOffset | null {
  if (
    !sameSize(from.oriented, to.oriented) ||
    !samePixelRect(from.cropPixels, to.cropPixels) ||
    from.image.width !== to.image.width ||
    from.image.height !== to.image.height ||
    from.baseRadius !== to.baseRadius
  ) {
    return null;
  }
  const a = baseRectInContent(from);
  const b = baseRectInContent(to);
  return { x: b.x - a.x, y: b.y - a.y };
}

/** Crop rect in whole oriented pixels; at least 1×1 and inside the image. */
export function imageCropPixels(crop: NormalizedRect, oriented: ImageSize): PixelRect {
  const x = clamp(Math.round(crop.x * oriented.width), 0, oriented.width - 1);
  const y = clamp(Math.round(crop.y * oriented.height), 0, oriented.height - 1);
  const width = clamp(Math.round(crop.width * oriented.width), 1, oriented.width - x);
  const height = clamp(Math.round(crop.height * oriented.height), 1, oriented.height - y);
  return { x, y, width, height };
}

/** Size of the cropped result in pixels, for the live readout. */
export function croppedPixelSize(source: ImageSize, geometry: ImageGeometry): ImageSize {
  const { width, height } = imageCropPixels(geometry.crop, orientedSize(source, geometry.rotation));
  return { width, height };
}

/**
 * Lays out the output. `scale` shrinks everything (image, padding, radius, shadow) together,
 * so a preview at 0.25 looks exactly like the export at 1.
 */
export function computeImageLayout(args: {
  readonly source: ImageSize;
  readonly geometry: ImageGeometry;
  readonly frame: FrameConfig;
  readonly scale?: number;
  /** The composition in view space (`imageCompositionBounds`); the base image when omitted. */
  readonly bounds?: NormalizedRect;
  /** Shapes that cast the frame shadow in an expanded composition (`compositionPieces`). */
  readonly pieces?: readonly CompositionPiece[];
}): ImageLayout {
  const scale = args.scale ?? 1;
  const oriented = orientedSize(args.source, args.geometry.rotation);
  const cropPixels = imageCropPixels(args.geometry.crop, oriented);
  const imageWidth = Math.max(1, Math.round(cropPixels.width * scale));
  const imageHeight = Math.max(1, Math.round(cropPixels.height * scale));
  const { frame } = args;
  const padding = frame.enabled ? Math.max(0, Math.round(frame.padding * scale)) : 0;

  // The composition's edges in base-image pixels; never inside the base image.
  const bounds = args.bounds ?? { x: 0, y: 0, width: 1, height: 1 };
  const left = Math.min(0, Math.round(bounds.x * imageWidth));
  const top = Math.min(0, Math.round(bounds.y * imageHeight));
  const right = Math.max(imageWidth, Math.round((bounds.x + bounds.width) * imageWidth));
  const bottom = Math.max(imageHeight, Math.round((bounds.y + bounds.height) * imageHeight));
  const expanded = left < 0 || top < 0 || right > imageWidth || bottom > imageHeight;
  const content: PixelRect = {
    x: padding,
    y: padding,
    width: right - left,
    height: bottom - top,
  };
  const image: PixelRect = {
    x: padding - left,
    y: padding - top,
    width: imageWidth,
    height: imageHeight,
  };

  const frameRadius = frame.enabled
    ? Math.min(
        Math.max(0, Math.round(frame.radius * scale)),
        Math.floor(Math.min(imageWidth, imageHeight) / 2),
      )
    : 0;
  const radius = expanded ? 0 : frameRadius;
  const shadow: FrameShadow | null =
    frame.enabled && frame.shadow && padding > 0
      ? {
          ambient: {
            blur: Math.max(1, Math.round(padding * 0.6)),
            offsetY: Math.round(padding * 0.2),
            opacity: 0.3,
          },
          contact: {
            blur: Math.max(1, Math.round(padding * 0.08)),
            offsetY: Math.max(1, Math.round(padding * 0.03)),
            opacity: 0.2,
          },
        }
      : null;
  // Output pixels per base source pixel, for layer radii.
  const k = imageWidth / cropPixels.width;
  const shadowShapes: readonly RoundedRect[] =
    shadow === null
      ? []
      : expanded
        ? (args.pieces ?? [{ rect: { x: 0, y: 0, width: 1, height: 1 }, radius: null }]).map(
            (piece) => {
              const rect: PixelRect = {
                x: image.x + Math.round(piece.rect.x * imageWidth),
                y: image.y + Math.round(piece.rect.y * imageHeight),
                width: Math.round(piece.rect.width * imageWidth),
                height: Math.round(piece.rect.height * imageHeight),
              };
              const wanted = piece.radius === null ? frameRadius : Math.round(piece.radius * k);
              return {
                rect,
                radius: Math.max(
                  0,
                  Math.min(wanted, Math.floor(Math.min(rect.width, rect.height) / 2)),
                ),
              };
            },
          )
        : [{ rect: content, radius }];
  return {
    oriented,
    cropPixels,
    output: { width: content.width + padding * 2, height: content.height + padding * 2 },
    image,
    content,
    radius,
    baseRadius: expanded ? frameRadius : 0,
    shadow,
    shadowShapes,
    hairline: frame.enabled && padding > 0 && !expanded ? Math.max(0.5, scale * 1.5) : 0,
  };
}

/** Scale (≤ 1) that keeps `size` under the longest edge `maxEdge`. */
export function scaleToFitEdge(size: ImageSize, maxEdge: number): number {
  const longest = Math.max(size.width, size.height);
  return longest <= maxEdge ? 1 : maxEdge / longest;
}

/** Scale (≤ 1) that keeps `size` under `maxPixels` total pixels (canvas area limits). */
export function scaleToFitArea(size: ImageSize, maxPixels: number): number {
  const area = size.width * size.height;
  return area <= maxPixels ? 1 : Math.sqrt(maxPixels / area);
}

/**
 * Scale (≤ 1) at which the layout `layoutAt` builds stays under `maxPixels`. Every part of a
 * layout rounds to whole pixels, so the exact `scaleToFitArea` scale can round back over the
 * limit; this steps down a pixel along the longest edge until the rounded output fits.
 */
export function scaleLayoutToFitArea(args: {
  readonly layoutAt: (scale: number) => Pick<ImageLayout, "output">;
  readonly maxPixels: number;
}): number {
  const { layoutAt, maxPixels } = args;
  const full = layoutAt(1).output;
  const step = 1 / Math.max(full.width, full.height);
  const fits = (scale: number) => {
    const { output } = layoutAt(scale);
    return output.width * output.height <= maxPixels;
  };
  let scale = scaleToFitArea(full, maxPixels);
  while (scale > step && !fits(scale)) scale -= step;
  return scale;
}

/** Largest canvas area iOS Safari will allocate. Desktop browsers allow far more. */
export const SAFE_CANVAS_PIXELS = 16_777_216;

/**
 * Longest canvas edge the stage relies on. Browsers refuse longer edges whatever the area
 * (Chromium past 65,535 px, Firefox past 32,767 px), and the stage's edge pass draws on a canvas
 * a few pixels larger than the composition. 16,384 leaves that margin under Firefox's limit and
 * matches the usual GPU texture limit, so 2D canvases stay accelerated.
 */
export const SAFE_CANVAS_EDGE = 16_384;

/** Whether a canvas of `size` stays within `SAFE_CANVAS_EDGE` and `SAFE_CANVAS_PIXELS`. */
function fitsCanvas({ width, height }: ImageSize): boolean {
  return (
    width <= SAFE_CANVAS_EDGE && height <= SAFE_CANVAS_EDGE && width * height <= SAFE_CANVAS_PIXELS
  );
}

/**
 * Whether every layout fits a canvas every browser allocates (`SAFE_CANVAS_EDGE` per edge,
 * `SAFE_CANVAS_PIXELS` in area). Pass every layout a render sizes canvases from: during a drag
 * the stage caches canvases in the layout the drag started from.
 */
export function layoutsFitCanvas(layouts: readonly Pick<ImageLayout, "output">[]): boolean {
  return layouts.every(({ output }) => fitsCanvas(output));
}

/**
 * The size of a canvas that a gesture only grows, so it holds `needed`: large enough for what it
 * already holds too, unless that would pass `SAFE_CANVAS_EDGE`, `SAFE_CANVAS_PIXELS` or
 * `maxPixels`, and then exactly `needed`.
 */
export function grownCanvasSize(
  retained: ImageSize | null,
  needed: ImageSize,
  maxPixels: number = SAFE_CANVAS_PIXELS,
): ImageSize {
  if (retained === null) return needed;
  const grown = {
    width: Math.max(retained.width, needed.width),
    height: Math.max(retained.height, needed.height),
  };
  return fitsCanvas(grown) && grown.width * grown.height <= maxPixels ? grown : needed;
}

/**
 * Most memory the stage may hold in full-resolution canvases at 1:1: 128 MiB, a conservative
 * policy rather than a browser constant. iOS Safari refuses canvas allocations once a page's
 * canvases pass a device-dependent total (reported around 384 MB on recent iPhones, less on older
 * ones), and an export in flight allocates its own; a third of the commonly reported total
 * leaves it room. Larger compositions show the preview, as they always did.
 */
export const FULL_DETAIL_CANVAS_BUDGET = 128 * 1024 * 1024;

/** What the document holds that makes the stage keep more full-resolution canvases at 1:1. */
export type FullDetailContents = {
  /** A background or shadow, painted on a canvas of the output's size. */
  readonly frame: boolean;
  /** A rounded edge or hairline, drawn on an offscreen copy of the display canvas. */
  readonly edge: boolean;
  /** Redaction boxes, redacted into up to three buffers beside the unredacted base. */
  readonly redactions: boolean;
  /**
   * Drawings or layers: the committed composition, the one under a dragged drawing, and the
   * painter's work canvas.
   */
  readonly annotations: boolean;
};

/** The most full-resolution canvases the stage holds at once at 1:1 for `contents`. */
export function fullDetailCanvasCount(contents: FullDetailContents): number {
  // The display canvas and the redaction cache's unredacted base are always there.
  return (
    2 +
    (contents.frame ? 1 : 0) +
    (contents.edge ? 1 : 0) +
    (contents.redactions ? 3 : 0) +
    (contents.annotations ? 3 : 0)
  );
}

/**
 * Whether the stage may draw at full resolution: every layout fits a canvas every browser
 * allocates, and the canvases it holds for `contents`, each counted at the largest layout's
 * output (4 bytes a pixel), stay within `FULL_DETAIL_CANVAS_BUDGET`. Pass every layout a render
 * sizes canvases from, as for `layoutsFitCanvas`.
 */
export function fullDetailFits(args: {
  readonly layouts: readonly Pick<ImageLayout, "output">[];
  readonly contents: FullDetailContents;
}): boolean {
  if (!layoutsFitCanvas(args.layouts)) return false;
  const largest = Math.max(0, ...args.layouts.map(({ output }) => output.width * output.height));
  return fullDetailCanvasCount(args.contents) * largest * 4 <= FULL_DETAIL_CANVAS_BUDGET;
}

/** Frame defaults sized to the image, so a 4K screenshot and a small crop both look framed. */
export function suggestedFrameSize(source: ImageSize): Pick<FrameConfig, "padding" | "radius"> {
  const longest = Math.max(source.width, source.height);
  return {
    padding: Math.round(clamp(longest * 0.06, 24, 400)),
    radius: Math.round(clamp(longest * 0.015, 8, 120)),
  };
}

// ---------------------------------------------------------------------------
// Export

export type ExportFormatInfo = {
  readonly format: ImageExportFormat;
  readonly label: string;
  readonly extension: string;
  /** Whether the format can store transparency. */
  readonly alpha: boolean;
  /** Encoder quality for lossy formats. */
  readonly quality: number | undefined;
};

export const IMAGE_EXPORT_FORMATS: readonly ExportFormatInfo[] = [
  { format: "image/png", label: "PNG", extension: "png", alpha: true, quality: undefined },
  { format: "image/jpeg", label: "JPEG", extension: "jpg", alpha: false, quality: 0.92 },
  { format: "image/webp", label: "WebP", extension: "webp", alpha: true, quality: 0.92 },
];

export function exportFormatInfo(format: ImageExportFormat): ExportFormatInfo {
  const info = IMAGE_EXPORT_FORMATS.find((entry) => entry.format === format);
  if (info === undefined) throw new Error(`Unknown export format ${format}`);
  return info;
}

/** What to paint behind the image before drawing it. */
export type ExportBackground =
  | { readonly kind: "transparent" }
  | { readonly kind: "frame"; readonly background: CanvasBackground }
  /** Formats without alpha get a white matte where the result would be transparent. */
  | { readonly kind: "matte" };

export function resolveExportBackground(args: {
  readonly frame: FrameConfig;
  readonly transparent: boolean;
  readonly format: ImageExportFormat;
}): ExportBackground {
  const { frame } = args;
  const background = frame.enabled && frame.preset !== "none" ? frameBackground(frame) : null;
  if (background !== null && !args.transparent) return { kind: "frame", background };
  if (exportFormatInfo(args.format).alpha) return { kind: "transparent" };
  return background === null ? { kind: "matte" } : { kind: "frame", background };
}

/** `shot.final.png` + JPEG → `shot.final-edited.jpg`. */
export function exportFileName(name: string, format: ImageExportFormat): string {
  const dot = name.lastIndexOf(".");
  const base = dot >= 0 ? name.slice(0, dot) : name;
  return `${base === "" ? "image" : base}-edited.${exportFormatInfo(format).extension}`;
}

// ---------------------------------------------------------------------------
// Redaction rendering

/**
 * Cell size in pixels for pixelate blocks and the blur's downsample step. It scales with the
 * image's long edge so a preview and the full-size export look the same.
 */
export function redactionCellSize(args: {
  readonly intensity: number;
  readonly imageLongEdge: number;
}): number {
  const t = clamp(args.intensity, 0, 1);
  return Math.max(2, Math.round(args.imageLongEdge * (0.008 + 0.03 * t)));
}

/** Rect in whole pixels covering a normalized rect, expanded outward so no edge pixel leaks. */
export function coverPixels(rect: NormalizedRect, size: ImageSize): PixelRect {
  const x0 = clamp(Math.floor(rect.x * size.width), 0, size.width);
  const y0 = clamp(Math.floor(rect.y * size.height), 0, size.height);
  const x1 = clamp(Math.ceil((rect.x + rect.width) * size.width), 0, size.width);
  const y1 = clamp(Math.ceil((rect.y + rect.height) * size.height), 0, size.height);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

// ---------------------------------------------------------------------------
// Repaint regions

/**
 * Whole pixels on a canvas of `size` covering `view` (0..1 over `base`, the base image's rect on
 * that canvas), grown by `margin` pixels on every side. Null when nothing of it is on the canvas.
 */
export function viewRectToCanvasPixels(args: {
  readonly view: NormalizedRect;
  readonly base: PixelRect;
  readonly margin: number;
  readonly size: ImageSize;
}): PixelRect | null {
  const { view, base, margin, size } = args;
  const x0 = clamp(Math.floor(base.x + view.x * base.width - margin), 0, size.width);
  const y0 = clamp(Math.floor(base.y + view.y * base.height - margin), 0, size.height);
  const x1 = clamp(Math.ceil(base.x + (view.x + view.width) * base.width + margin), 0, size.width);
  const y1 = clamp(
    Math.ceil(base.y + (view.y + view.height) * base.height + margin),
    0,
    size.height,
  );
  if (!(x1 > x0 && y1 > y0)) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** The smallest rect holding both; either may be null (no area). */
export function unionPixelRects(a: PixelRect | null, b: PixelRect | null): PixelRect | null {
  if (a === null) return b;
  if (b === null) return a;
  const x0 = Math.min(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const x1 = Math.max(a.x + a.width, b.x + b.width);
  const y1 = Math.max(a.y + a.height, b.y + b.height);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}
