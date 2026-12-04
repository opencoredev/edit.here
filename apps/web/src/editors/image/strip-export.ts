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
 *   JPEG encoder.
 */
import {
  baseRectInContent,
  composeAffine,
  exportFormatInfo,
  pixelsDrawnInto,
  planStrips,
  resolveExportBackground,
  sourceRectToView,
  sourceToContentAffine,
  type ExportBackground,
  type ImageAnnotation,
  type ImageDocumentState,
  type ImageExportFormat,
  type ImageSize,
  type RowSpan,
} from "@edit-here/core";
import type { SourceRegions } from "./export-source";
import { JpegStream } from "./jpeg-encode";
import { paintCanvasBackground } from "./paint-background";
import { PngStream, type RgbaPixels } from "./png-encode";
import {
  BLACKOUT,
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

/** The most pixels a strip canvas holds. */
const STRIP_PIXELS = 1 << 23;
/** The most pixels of composition a box's cells are taken from in one go. */
const CELL_SOURCE_PIXELS = 12_000_000;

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
  layers: LayerSources;
  format: StripFormat;
}): Promise<Blob> {
  const { regions, sourceSize, state, layers } = args;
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
  const storedToContent = composeAffine(
    sourceToContentAffine({ layout, geometry: state, sourceSize }),
    regions.toSource,
  );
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
    const canvas = createCanvas(span.right - span.left, span.bottom - span.top);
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
            ctx.save();
            // The source outside the crop would otherwise show around the base.
            roundedPath(ctx, base, layout.baseRadius);
            ctx.clip();
            ctx.transform(...storedToContent);
            ctx.drawImage(
              piece.image,
              piece.sx,
              piece.sy,
              stored.width,
              stored.height,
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
          // The soften pass blurs the upscaled cells; rows past its reach can't change this span.
          const reach = 3 * softenRadius(cell) + 2;
          const top = Math.max(px.y, span.top - reach);
          const bottom = Math.min(px.y + px.height, span.bottom + reach);
          if (bottom <= top) break;
          const soft = createCanvas(px.width, bottom - top);
          const softCtx = context2d(soft);
          softCtx.translate(-px.x, -top);
          drawRedactionCells({ ctx: softCtx, px, style: "blur", cell, cells: boxCells });
          softenRedaction({ ctx, px, cell, soft, softAt: { x: px.x, y: top } });
          release(soft);
          break;
        }
        case "annotate":
          drawAnnotationsThen(
            {
              ctx,
              canvas,
              annotations: [step.annotation],
              geometry: state,
              sourceSize,
              layout,
              layers,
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
    return canvas;
  };

  /** A box's cells: the composition under it, before it, downsampled to one sample per cell. */
  const takeCells = async (index: number, placed: PlacedRedaction): Promise<AnyCanvas> => {
    const { px, cell } = placed;
    const { cols, rows } = redactionCellCount(px, cell);
    const small = createCanvas(cols, rows);
    const smallCtx = context2d(small);
    const reach = redactionReadReach(placed);
    const rowsPerCell = px.height / rows;
    // Only the box's columns, and what filtering reads around them, are drawn.
    const left = Math.max(0, Math.floor(px.x) - reach);
    const right = Math.min(content.width, Math.ceil(px.x + px.width) + reach);
    const sourceRows = Math.max(1, Math.floor(CELL_SOURCE_PIXELS / (right - left)) - 2 * reach);
    const chunk = Math.max(1, Math.floor(sourceRows / rowsPerCell));
    for (let first = 0; first < rows; first += chunk) {
      const last = Math.min(rows, first + chunk);
      const y0 = px.y + first * rowsPerCell;
      const y1 = px.y + last * rowsPerCell;
      const span = {
        left,
        right,
        top: Math.max(0, Math.floor(y0) - reach),
        bottom: Math.min(content.height, Math.ceil(y1) + reach),
      };
      const under = await composition(span, index);
      smallCtx.drawImage(
        under,
        px.x - left,
        y0 - span.top,
        px.width,
        y1 - y0,
        0,
        first,
        cols,
        last - first,
      );
      release(under);
    }
    return small;
  };
  for (const [index, step] of steps.entries()) {
    if (step.kind === "redact" && step.placed.redaction.style !== "blackout") {
      cells.set(index, await takeCells(index, step.placed));
    }
  }

  const background = resolveExportBackground({
    frame: state.frame,
    transparent: state.transparent,
    format: args.format,
  });
  const encoder: Encoder =
    args.format === "image/jpeg"
      ? new JpegStream({ ...output, quality: exportFormatInfo(args.format).quality ?? 0.92 })
      : new PngStream({ ...output, alpha: !paintsOpaque(background) });
  const clampRow = (row: number) => Math.max(0, Math.min(content.height, row));
  for (const strip of planStrips({
    height: output.height,
    maxRows: STRIP_PIXELS / output.width,
  })) {
    const canvas = createCanvas(output.width, strip.bottom - strip.top);
    const ctx = context2d(canvas);
    ctx.translate(0, -strip.top);
    // A row more on each side, so the composition is filtered alike across strips.
    const top = clampRow(Math.floor(strip.top - layout.content.y) - 1);
    const bottom = clampRow(Math.ceil(strip.bottom - layout.content.y) + 1);
    const image =
      bottom > top
        ? {
            canvas: await composition({ left: 0, right: content.width, top, bottom }, steps.length),
            top,
          }
        : null;
    paintOutput({ ctx, image, layout, background });
    if (image !== null) release(image.canvas);
    encoder.push(ctx.getImageData(0, 0, output.width, strip.bottom - strip.top));
    release(canvas);
  }
  for (const small of cells.values()) release(small);
  return encoder.finish();
}
