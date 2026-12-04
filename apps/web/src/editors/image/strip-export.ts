/**
 * Exports a large photo a strip of rows at a time, reading the file a region at a time, so no
 * canvas or bitmap ever holds the whole picture: what a phone's canvas limits need for a 48 MP
 * photo. It draws the same pipeline as `exportImageBlob` in `render.ts`, strip by strip:
 *
 * - the composition (base image, redactions, annotations and image layers, each layer redacted
 *   again) is drawn as a list of steps, only for the rows a strip needs;
 * - a pixelate or blur box depends on the pixels under its whole rect, so its cells (one sample
 *   per cell) are taken first, from the composition as it stands before the box, and each strip
 *   paints the box from them;
 * - each output strip paints background, shadow and composition, then goes to a streaming PNG or
 *   JPEG encoder; a result of at most 12 MP (a small photo under large layers) is painted into one
 *   canvas instead and encoded by the browser, as `exportImageBlob` encodes it.
 */
import {
  affineRectBounds,
  baseRectInContent,
  composeAffine,
  exportFormatInfo,
  imageLayerCrop,
  invertAffine,
  isImageLayer,
  layerPictureToSource,
  pixelsDrawnInto,
  readSizeFor,
  planStrips,
  resolveExportBackground,
  sourceRectToView,
  sourceToContentAffine,
  type ExportBackground,
  type ImageAnnotation,
  type ImageDocumentState,
  type ImageExportFormat,
  type ImageLayer,
  type ImageSize,
  type PixelRect,
  type RowSpan,
} from "@edit-here/core";
import type { SourceRegions } from "./export-source";
import { LARGE_PHOTO_PIXELS } from "../../lib/image-header";
import { JpegStream } from "./jpeg-encode";
import { paintCanvasBackground } from "./paint-background";
import { PngStream, type RgbaPixels } from "./png-encode";
import {
  BLACKOUT,
  canvasToBlob,
  context2d,
  createCanvas,
  drawAnnotationsThen,
  drawRedactionCells,
  layoutForState,
  NO_DRAFTS,
  paintOutput,
  placeRedactions,
  redactionCellCount,
  redactionReadReach,
  roundedPath,
  softenRadius,
  softenRedaction,
  type AnyCanvas,
  type LayerSources,
  type PlacedRedaction,
} from "./render";

/**
 * The most pixels a strip canvas holds: a quarter as many when image layers are drawn, since a
 * strip then also reads a piece of a layer of up to `LAYER_OVERSAMPLE` squared times its pixels.
 */
const STRIP_PIXELS = 1 << 23;
/**
 * How much larger than drawn a layer's pixels are read. Drawing them then scales down, as a
 * whole-canvas export does, rather than resampling at about 1:1 off the pixel grid, which blurs.
 */
const LAYER_OVERSAMPLE = 1.5;
/** The most pixels of composition a box's cells are taken from in one go. */
const CELL_SOURCE_PIXELS = 12_000_000;
/** The smallest side of a tile a blur box's soften pass draws at a time. */
const MIN_TILE = 256;

/** The formats written in strips; WebP has no streaming encoder here. */
export type StripFormat = Exclude<ImageExportFormat, "image/webp">;

export function isStripFormat(format: ImageExportFormat): format is StripFormat {
  return format !== "image/webp";
}

/** Part of the composition: rows top to bottom, columns left to right. */
type Area = RowSpan & { readonly left: number; readonly right: number };

/** One step of drawing the composition, in order. */
type Step =
  | { readonly kind: "base" }
  | { readonly kind: "redact"; readonly placed: PlacedRedaction }
  | { readonly kind: "annotate"; readonly annotation: ImageAnnotation };

type Encoder = { push(pixels: RgbaPixels): void; finish(): Blob };

type Ctx = ReturnType<typeof context2d>;

/** Image layers for `drawAnnotationsThen`, which here draws everything but them. */
const NO_LAYERS: LayerSources = new Map();

function areaRect(area: Area): PixelRect {
  return {
    x: area.left,
    y: area.top,
    width: area.right - area.left,
    height: area.bottom - area.top,
  };
}

/** The overlap of a and b, or null when they don't overlap. */
function intersect(a: PixelRect, b: PixelRect): PixelRect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

/** The whole pixels covering rect. */
function roundOut(rect: PixelRect): PixelRect {
  const x = Math.floor(rect.x);
  const y = Math.floor(rect.y);
  return {
    x,
    y,
    width: Math.ceil(rect.x + rect.width) - x,
    height: Math.ceil(rect.y + rect.height) - y,
  };
}

function redact(placed: PlacedRedaction): Step {
  return { kind: "redact", placed };
}

/** Frees a canvas's pixels now rather than whenever it is collected. */
function release(canvas: AnyCanvas): void {
  canvas.width = 0;
  canvas.height = 0;
}

/** True when every pixel the background paints is opaque, judged on a small copy of it. */
function paintsOpaque(background: ExportBackground): boolean {
  switch (background.kind) {
    case "transparent":
      return false;
    case "matte":
      return true;
    case "frame": {
      const probe = createCanvas(64, 64);
      const ctx = context2d(probe);
      paintCanvasBackground(ctx, background.background, { width: 64, height: 64 });
      const { data } = ctx.getImageData(0, 0, 64, 64);
      release(probe);
      for (let i = 3; i < data.length; i += 4) if (data[i] !== 255) return false;
      return true;
    }
    default: {
      const _exhaustive: never = background;
      return _exhaustive;
    }
  }
}

/**
 * Renders the result at full resolution and encodes it like `exportImageBlob`, holding at most a
 * strip of it at a time.
 */
export async function exportImageStrips(args: {
  regions: SourceRegions;
  sourceSize: ImageSize;
  state: ImageDocumentState;
  /** The drawn image layers by asset id, each read a region at a time too. */
  layers: ReadonlyMap<string, SourceRegions>;
  format: StripFormat;
  signal?: AbortSignal | undefined;
}): Promise<Blob> {
  const { regions, sourceSize, state, layers, signal } = args;
  const layout = layoutForState({ sourceSize, state });
  const content: ImageSize = {
    width: Math.max(1, Math.round(layout.content.width)),
    height: Math.max(1, Math.round(layout.content.height)),
  };
  const output: ImageSize = {
    width: Math.max(1, Math.round(layout.output.width)),
    height: Math.max(1, Math.round(layout.output.height)),
  };
  const base = baseRectInContent(layout);
  const sourceToContent = sourceToContentAffine({ layout, geometry: state, sourceSize });
  const storedToContent = composeAffine(sourceToContent, regions.toSource);
  const pass = {
    redactions: state.redactions,
    geometry: state,
    layout,
    sourceSize,
    drafts: NO_DRAFTS,
  };
  const steps: Step[] = [{ kind: "base" }, ...placeRedactions(pass, null).map(redact)];
  for (const annotation of state.annotations) {
    steps.push({ kind: "annotate", annotation });
    if (annotation.kind === "image" && layers.has(annotation.assetId)) {
      steps.push(...placeRedactions(pass, sourceRectToView(annotation.rect, state)).map(redact));
    }
  }
  /** Each pixelate or blur step's cells, by step index. */
  const cells = new Map<number, AnyCanvas>();

  /** The composition within `span`, with the steps before `upto` drawn. */
  const composition = async (span: Area, upto: number): Promise<AnyCanvas> => {
    signal?.throwIfAborted();
    const canvas = createCanvas(span.right - span.left, span.bottom - span.top);
    try {
      await drawComposition(canvas, span, upto);
    } catch (cause) {
      release(canvas);
      throw cause;
    }
    return canvas;
  };

  /**
   * Draws the part of an image layer within span, like `drawAnnotationsThen` draws it whole: its
   * crop of the picture stretched over its rect, clipped to the rect's rounded corners. Only the
   * picture's pixels that land in span are read, scaled down to a little over the size they are
   * drawn at (`LAYER_OVERSAMPLE`).
   */
  async function drawLayer(ctx: Ctx, span: Area, layer: ImageLayer): Promise<void> {
    const picture = layers.get(layer.assetId);
    if (picture === undefined) return;
    const rect: PixelRect = {
      x: layer.rect.x * sourceSize.width,
      y: layer.rect.y * sourceSize.height,
      width: layer.rect.width * sourceSize.width,
      height: layer.rect.height * sourceSize.height,
    };
    const toSource = composeAffine(
      layerPictureToSource({ layer, picture: picture.size, sourceSize }),
      picture.toSource,
    );
    const toContent = composeAffine(sourceToContent, toSource);
    const shown = intersect(areaRect(span), affineRectBounds(sourceToContent, rect));
    if (shown === null) return;
    const drawn = pixelsDrawnInto({ toCanvas: toContent, rect: shown, size: picture.stored });
    const crop = imageLayerCrop(layer);
    const cropped = affineRectBounds(invertAffine(picture.toSource), {
      x: crop.x * picture.size.width,
      y: crop.y * picture.size.height,
      width: crop.width * picture.size.width,
      height: crop.height * picture.size.height,
    });
    const stored = drawn === null ? null : intersect(drawn, roundOut(cropped));
    if (stored === null) return;
    const drawnSize = readSizeFor({ toCanvas: toContent, rect: stored });
    const piece = await picture.read(stored, {
      width: Math.min(stored.width, Math.ceil(drawnSize.width * LAYER_OVERSAMPLE)),
      height: Math.min(stored.height, Math.ceil(drawnSize.height * LAYER_OVERSAMPLE)),
    });
    try {
      signal?.throwIfAborted();
      ctx.save();
      ctx.transform(...sourceToContent);
      roundedPath(ctx, rect, Math.min(layer.radius, Math.min(rect.width, rect.height) / 2));
      ctx.clip();
      ctx.transform(...toSource);
      ctx.drawImage(
        piece.image,
        piece.sx,
        piece.sy,
        piece.width,
        piece.height,
        stored.x,
        stored.y,
        stored.width,
        stored.height,
      );
      ctx.restore();
    } finally {
      piece.close();
    }
  }

  async function drawComposition(canvas: AnyCanvas, span: Area, upto: number): Promise<void> {
    const ctx = context2d(canvas);
    ctx.translate(-span.left, -span.top);
    for (const [index, step] of steps.slice(0, upto).entries()) {
      switch (step.kind) {
        case "base": {
          const stored = pixelsDrawnInto({
            toCanvas: storedToContent,
            rect: {
              x: span.left,
              y: span.top,
              width: span.right - span.left,
              height: span.bottom - span.top,
            },
            size: regions.stored,
          });
          if (stored === null) break;
          const piece = await regions.read(stored);
          try {
            signal?.throwIfAborted();
            ctx.save();
            // The source outside the crop would otherwise show around the base.
            roundedPath(ctx, base, layout.baseRadius);
            ctx.clip();
            ctx.transform(...storedToContent);
            ctx.drawImage(
              piece.image,
              piece.sx,
              piece.sy,
              piece.width,
              piece.height,
              stored.x,
              stored.y,
              stored.width,
              stored.height,
            );
            ctx.restore();
          } finally {
            piece.close();
          }
          break;
        }
        case "redact": {
          const { px, cell, redaction } = step.placed;
          if (redaction.style === "blackout") {
            ctx.fillStyle = BLACKOUT;
            ctx.fillRect(px.x, px.y, px.width, px.height);
            break;
          }
          const boxCells = cells.get(index);
          if (boxCells === undefined) throw new Error("A redaction's cells were not taken.");
          drawRedactionCells({ ctx, px, style: redaction.style, cell, cells: boxCells });
          if (redaction.style !== "blur" || !("filter" in ctx)) break;
          // The soften pass blurs the upscaled cells; pixels past its reach can't change a tile,
          // so each tile of the span blurs only its own cells and that reach around them.
          const reach = 3 * softenRadius(cell) + 2;
          const box = { left: px.x, right: px.x + px.width, top: px.y, bottom: px.y + px.height };
          const left = Math.max(box.left, span.left);
          const right = Math.min(box.right, span.right);
          const top = Math.max(box.top, span.top);
          const bottom = Math.min(box.bottom, span.bottom);
          if (right <= left || bottom <= top) break;
          const side = Math.max(MIN_TILE, Math.floor(Math.sqrt(CELL_SOURCE_PIXELS)) - 2 * reach);
          const tileHeight = Math.min(bottom - top, side);
          const tileWidth = Math.max(
            side,
            Math.floor(CELL_SOURCE_PIXELS / (tileHeight + 2 * reach)) - 2 * reach,
          );
          for (let y = top; y < bottom; y += tileHeight) {
            for (let x = left; x < right; x += tileWidth) {
              const tile = {
                left: x,
                right: Math.min(right, x + tileWidth),
                top: y,
                bottom: Math.min(bottom, y + tileHeight),
              };
              const at = {
                x: Math.max(box.left, tile.left - reach),
                y: Math.max(box.top, tile.top - reach),
              };
              const soft = createCanvas(
                Math.min(box.right, tile.right + reach) - at.x,
                Math.min(box.bottom, tile.bottom + reach) - at.y,
              );
              try {
                const softCtx = context2d(soft);
                softCtx.translate(-at.x, -at.y);
                drawRedactionCells({ ctx: softCtx, px, style: "blur", cell, cells: boxCells });
                ctx.save();
                ctx.beginPath();
                ctx.rect(tile.left, tile.top, tile.right - tile.left, tile.bottom - tile.top);
                ctx.clip();
                softenRedaction({ ctx, px, cell, soft, softAt: at });
                ctx.restore();
              } finally {
                release(soft);
              }
            }
          }
          break;
        }
        case "annotate":
          if (isImageLayer(step.annotation)) {
            await drawLayer(ctx, span, step.annotation);
            break;
          }
          drawAnnotationsThen(
            {
              ctx,
              canvas,
              annotations: [step.annotation],
              geometry: state,
              sourceSize,
              layout,
              layers: NO_LAYERS,
              redactions: state.redactions,
            },
            () => undefined,
          );
          break;
        default: {
          const _exhaustive: never = step;
          return _exhaustive;
        }
      }
    }
  }

  /**
   * A box's cells: the composition under it, before it, downsampled to one sample per cell. It is
   * drawn a block of cells at a time, with what filtering reads around them: whole rows of cells
   * while they fit, columns of a row otherwise.
   */
  const takeCells = async (index: number, placed: PlacedRedaction): Promise<void> => {
    const { px, cell } = placed;
    const { cols, rows } = redactionCellCount(px, cell);
    const small = createCanvas(cols, rows);
    cells.set(index, small);
    const smallCtx = context2d(small);
    const colsPerCell = px.width / cols;
    const rowsPerCell = px.height / rows;
    // A cell so large that it and its full reach pass the budget reads two cells around it
    // instead of four, so its cells come from a few wide blocks rather than one block each.
    const largest = Math.max(colsPerCell, rowsPerCell);
    const fit = Math.floor((Math.sqrt(CELL_SOURCE_PIXELS) - largest) / 2) - 1;
    const full = redactionReadReach(placed);
    const reach = Math.max(0, full <= fit ? full : Math.min(fit, 2 * Math.ceil(largest) + 4));
    /** The pixels drawn for the cells `first` to `last` along a side, with their reach. */
    const extent = (start: number, perCell: number, first: number, last: number, limit: number) => {
      const from = start + first * perCell;
      const to = start + last * perCell;
      return {
        from,
        to,
        low: Math.max(0, Math.floor(from) - reach),
        high: Math.min(limit, Math.ceil(to) + reach),
      };
    };
    const cellRowHeight = Math.ceil(rowsPerCell) + 2 * reach + 2;
    const boxWidth = extent(px.x, colsPerCell, 0, cols, content.width);
    const colChunk =
      (boxWidth.high - boxWidth.low) * cellRowHeight <= CELL_SOURCE_PIXELS
        ? cols
        : Math.max(
            1,
            Math.floor(
              (Math.floor(CELL_SOURCE_PIXELS / cellRowHeight) - 2 * reach - 2) / colsPerCell,
            ),
          );
    for (let firstCol = 0; firstCol < cols; firstCol += colChunk) {
      const lastCol = Math.min(cols, firstCol + colChunk);
      const across = extent(px.x, colsPerCell, firstCol, lastCol, content.width);
      const width = across.high - across.low;
      const sourceRows = Math.floor(CELL_SOURCE_PIXELS / width) - 2 * reach - 2;
      const chunk = Math.max(1, Math.floor(sourceRows / rowsPerCell));
      for (let first = 0; first < rows; first += chunk) {
        const last = Math.min(rows, first + chunk);
        const down = extent(px.y, rowsPerCell, first, last, content.height);
        const span = { left: across.low, right: across.high, top: down.low, bottom: down.high };
        const under = await composition(span, index);
        try {
          smallCtx.drawImage(
            under,
            across.from - span.left,
            down.from - span.top,
            across.to - across.from,
            down.to - down.from,
            firstCol,
            first,
            lastCol - firstCol,
            last - first,
          );
        } finally {
          release(under);
        }
      }
    }
  };
  const background = resolveExportBackground({
    frame: state.frame,
    transparent: state.transparent,
    format: args.format,
  });
  const { quality } = exportFormatInfo(args.format);
  // A result no larger than a photo decoded whole is painted strip by strip into one canvas and
  // encoded as a whole-canvas export is, so it differs from one only in how layers are read.
  const sink: { readonly whole: AnyCanvas } | { readonly encoder: Encoder } =
    output.width * output.height <= LARGE_PHOTO_PIXELS
      ? { whole: createCanvas(output.width, output.height) }
      : {
          encoder:
            args.format === "image/jpeg"
              ? new JpegStream({ ...output, quality: quality ?? 0.92 })
              : new PngStream({ ...output, alpha: !paintsOpaque(background) }),
        };
  const clampRow = (row: number) => Math.max(0, Math.min(content.height, row));
  try {
    for (const [index, step] of steps.entries()) {
      if (step.kind === "redact" && step.placed.redaction.style !== "blackout") {
        await takeCells(index, step.placed);
      }
    }
    for (const strip of planStrips({
      height: output.height,
      maxRows: (layers.size > 0 ? STRIP_PIXELS / 4 : STRIP_PIXELS) / output.width,
    })) {
      signal?.throwIfAborted();
      const rows = strip.bottom - strip.top;
      const canvas = "whole" in sink ? sink.whole : createCanvas(output.width, rows);
      try {
        const ctx = context2d(canvas);
        ctx.save();
        if ("whole" in sink) {
          ctx.beginPath();
          ctx.rect(0, strip.top, output.width, rows);
          ctx.clip();
        } else ctx.translate(0, -strip.top);
        // A row more on each side, so the composition is filtered alike across strips.
        const top = clampRow(Math.floor(strip.top - layout.content.y) - 1);
        const bottom = clampRow(Math.ceil(strip.bottom - layout.content.y) + 1);
        const image =
          bottom > top
            ? {
                canvas: await composition(
                  { left: 0, right: content.width, top, bottom },
                  steps.length,
                ),
                top,
              }
            : null;
        try {
          paintOutput({ ctx, image, layout, background });
        } finally {
          if (image !== null) release(image.canvas);
        }
        ctx.restore();
        signal?.throwIfAborted();
        if ("encoder" in sink) sink.encoder.push(ctx.getImageData(0, 0, output.width, rows));
      } finally {
        if ("encoder" in sink) release(canvas);
      }
    }
    return "whole" in sink
      ? await canvasToBlob(sink.whole, args.format, quality)
      : sink.encoder.finish();
  } finally {
    if ("whole" in sink) release(sink.whole);
    for (const small of cells.values()) release(small);
  }
}
