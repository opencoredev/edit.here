/**
 * Keeps the stage canvas in step with the document while repainting as little as possible.
 *
 * A paint is a cached composition canvas (`under`) with some annotations drawn over it. Every
 * drawing happens on an offscreen work canvas, the same kind of canvas the export renders on,
 * and only the pixels that changed are copied to the display canvas. Two rules keep a partial
 * repaint exactly equal to a full one:
 *
 * - The pixels that can differ are the old and new footprint of the one annotation that was
 *   added or swapped, plus, with redactions present, the footprint of each picture above it,
 *   which redacts again whatever lies under it; everywhere else the old paint is already right.
 * - An annotation redrawn inside the region is never cut by it: the region grows until each
 *   annotation is wholly inside or wholly outside, because a clip through a path can change how
 *   its edges are antialiased.
 */
import {
  annotationChangeRegion,
  grownCanvasSize,
  isImageLayer,
  planRedactionRepaint,
  unionPixelRects,
  type ImageAnnotation,
  type ImageDocumentState,
  type ImageLayout,
  type ImageSize,
  type PixelOffset,
  type PixelRect,
  type PixelRepaint,
  type RedactionBox,
  type RedactionFootprint,
} from "@edit-here/core";
import {
  annotationPaintRect,
  context2d,
  createCanvas,
  emptyCanvas,
  HAIRLINE_STROKE,
  paintComposition,
  roundedPath,
  type AnyCanvas,
  type LayerSources,
} from "./render";

type DocGeometry = Pick<ImageDocumentState, "crop" | "rotation" | "flipX">;

/** What the stage shows: `shows`, of which all but the last `extras.length` are in `under`. */
export type StagePaint = {
  /** A composition canvas holding the base image, its redactions and the leading annotations. */
  readonly under: AnyCanvas;
  /**
   * Where `under`'s origin goes on this paint's composition: zero, or the base image's move
   * while a dragged layer grows the composition around a cache drawn before it did.
   */
  readonly underAt: PixelOffset;
  /** Drawn over `under`, in order; the tail of `shows`. */
  readonly extras: readonly ImageAnnotation[];
  /** Every annotation on screen, in paint order. */
  readonly shows: readonly ImageAnnotation[];
  readonly layout: ImageLayout;
  readonly geometry: DocGeometry;
  readonly sourceSize: ImageSize;
  readonly layers: LayerSources;
  readonly redactions: readonly RedactionBox[];
  /** `redactionFootprints` of `redactions` as `under` was redacted with them. */
  readonly redactionBoxes: readonly RedactionFootprint[];
  /**
   * `textFontGeneration()` when `under` was drawn. Text drawn before the text font loaded used
   * a fallback, so a paint of another generation shares no pixels with this one.
   */
  readonly fonts: number;
};

const FULL: PixelRepaint = { kind: "full" };
const ORIGIN: PixelOffset = { x: 0, y: 0 };
const NONE: PixelRepaint = { kind: "none" };

/** Whether two paints lay out the same image and drawings, so at most their redactions differ. */
function sameGeometry(a: StagePaint, b: StagePaint): boolean {
  return (
    a.layout === b.layout &&
    a.geometry === b.geometry &&
    a.sourceSize === b.sourceSize &&
    a.layers === b.layers &&
    a.fonts === b.fonts
  );
}

function atOrigin(paint: StagePaint): boolean {
  return paint.underAt.x === 0 && paint.underAt.y === 0;
}

/**
 * The pixels that differ when only the redaction boxes changed: the ones the redaction repaint
 * plan restores and redoes. Drawings composite pixel by pixel over the redacted image, so they
 * change nothing outside it, except a picture, which is redacted again against every box.
 */
function redactionChange(previous: StagePaint, next: StagePaint): PixelRepaint {
  if (
    !sameGeometry(previous, next) ||
    previous.shows !== next.shows ||
    !atOrigin(previous) ||
    !atOrigin(next) ||
    next.shows.some(isImageLayer)
  ) {
    return FULL;
  }
  const plan = planRedactionRepaint({
    previous: previous.redactionBoxes,
    next: next.redactionBoxes,
  });
  switch (plan.kind) {
    case "none":
      return NONE;
    case "full":
      return FULL;
    case "partial": {
      const rect = plan.region.reduce<PixelRect | null>(unionPixelRects, null);
      return rect === null ? NONE : { kind: "region", rect };
    }
    default: {
      const _exhaustive: never = plan;
      return _exhaustive;
    }
  }
}

type Footprint = {
  readonly layout: ImageLayout;
  readonly geometry: DocGeometry;
  /** The paint's `fonts` when measured: text ink changes once the text font loads. */
  readonly fonts: number;
  readonly rect: PixelRect | null;
};

// Annotations are immutable, so each one's footprint holds until the layout changes or the text
// font finishes loading.
const footprints = new WeakMap<ImageAnnotation, Footprint>();

function footprint(annotation: ImageAnnotation, paint: StagePaint): PixelRect | null {
  const cached = footprints.get(annotation);
  if (
    cached !== undefined &&
    cached.layout === paint.layout &&
    cached.geometry === paint.geometry &&
    cached.fonts === paint.fonts
  ) {
    return cached.rect;
  }
  const rect = annotationPaintRect({ ...paint, annotation });
  footprints.set(annotation, {
    layout: paint.layout,
    geometry: paint.geometry,
    fonts: paint.fonts,
    rect,
  });
  return rect;
}

function intersects(a: PixelRect, b: PixelRect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function contains(outer: PixelRect, inner: PixelRect): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

/**
 * The pixels that differ between what `previous` and `next` render: the old and new footprint
 * of the one annotation that changed, and, with redactions present, every picture above it,
 * since a picture re-redacts what lies under it (see `annotationChangeRegion`). When the
 * redaction boxes changed instead, the pixels their repaint redoes (see `redactionChange`).
 */
function changedPixels(previous: StagePaint, next: StagePaint): PixelRepaint {
  // Only the annotations differ when both draw onto the same base. The same boxes can be drawn
  // at draft and then exact quality, so their footprints are compared too.
  if (
    !sameGeometry(previous, next) ||
    previous.redactions !== next.redactions ||
    previous.redactionBoxes !== next.redactionBoxes
  ) {
    return redactionChange(previous, next);
  }
  return annotationChangeRegion({
    before: previous.shows,
    after: next.shows,
    footprint: (annotation) => footprint(annotation, next),
    redacted: next.redactions.length > 0,
  });
}

/**
 * Grows `rect` until no annotation drawn over the cache crosses its edge. A picture is redacted
 * again against what lies under it, so with redactions present a picture repaints everything.
 */
function closeOver(rect: PixelRect, paint: StagePaint): PixelRepaint {
  if (paint.redactions.length > 0 && paint.extras.some(isImageLayer)) return FULL;
  let region = rect;
  let grown = true;
  while (grown) {
    grown = false;
    for (const annotation of paint.extras) {
      const box = footprint(annotation, paint);
      if (box === null || !intersects(box, region) || contains(region, box)) continue;
      region = unionPixelRects(region, box) ?? region;
      grown = true;
    }
  }
  return { kind: "region", rect: region };
}

/**
 * The image's rounded edge and hairline, drawn into the display canvas as `compositeOutput`
 * draws them, so the corners antialias exactly as the export's. Null leaves the edge to CSS.
 */
export type StageEdge = {
  readonly radius: number;
  readonly hairline: number;
  /**
   * Where the image sits on the export canvas. The edge is drawn at the same place: a rounded
   * corner's antialiasing depends on where on the canvas it falls.
   */
  readonly at: PixelOffset;
};

function sameEdge(a: StageEdge | null, b: StageEdge | null): boolean {
  return (
    a === b ||
    (a !== null &&
      b !== null &&
      a.radius === b.radius &&
      a.hairline === b.hairline &&
      a.at.x === b.at.x &&
      a.at.y === b.at.y)
  );
}

function regionRect(target: HTMLCanvasElement, repaint: PixelRepaint): PixelRect | null {
  switch (repaint.kind) {
    case "none":
      return null;
    case "region":
      return repaint.rect;
    case "full":
      return { x: 0, y: 0, width: target.width, height: target.height };
    default: {
      const _exhaustive: never = repaint;
      return _exhaustive;
    }
  }
}

/** Copies `r` onto `target` from where it sits on `source`, which is offset by `from`. */
function copyRect(target: AnyCanvas, source: AnyCanvas, r: PixelRect, from: PixelOffset): void {
  const ctx = context2d(target);
  ctx.clearRect(r.x, r.y, r.width, r.height);
  ctx.drawImage(source, r.x + from.x, r.y + from.y, r.width, r.height, r.x, r.y, r.width, r.height);
}

/**
 * Draws `r` of `source` inside the rounded edge onto `edged`, an offscreen canvas like the
 * export's, whose antialiasing a page canvas does not share. Pixels outside `r` keep their
 * stroke, so the hairline is stroked only inside it.
 */
function drawEdged(edged: AnyCanvas, source: AnyCanvas, r: PixelRect, edge: StageEdge): void {
  const { at } = edge;
  const size = { width: edged.width - at.x, height: edged.height - at.y };
  const ctx = context2d(edged);
  ctx.clearRect(r.x + at.x, r.y + at.y, r.width, r.height);
  ctx.save();
  ctx.beginPath();
  ctx.rect(r.x + at.x, r.y + at.y, r.width, r.height);
  ctx.clip();
  roundedPath(ctx, { ...at, ...size }, edge.radius);
  ctx.clip();
  ctx.drawImage(source, r.x, r.y, r.width, r.height, r.x + at.x, r.y + at.y, r.width, r.height);
  if (edge.hairline > 0) {
    ctx.lineWidth = edge.hairline * 2;
    ctx.strokeStyle = HAIRLINE_STROKE;
    ctx.stroke();
  }
  ctx.restore();
}

/** How long the work canvas outlives the gesture that needed it. */
const RELEASE_AFTER_MS = 2000;

export type StagePainter = {
  /**
   * Brings `display` to `next`, sizing it to the composition. The work canvas it draws on holds
   * at most `workPixels` pixels, or exactly the composition when that is larger.
   */
  readonly paint: (
    display: HTMLCanvasElement,
    next: StagePaint,
    edge: StageEdge | null,
    workPixels: number,
  ) => void;
  /**
   * Empties the offscreen canvases the painter keeps and forgets what they held, so switching
   * between preview and full pixels never holds both. The display keeps its pixels.
   */
  readonly retire: () => void;
};

export function createStagePainter(): StagePainter {
  // Kept for a gesture and only grown during it, so a drag that resizes the composition on every
  // move doesn't allocate each time (except while a picture is redacted again; see below).
  let work: AnyCanvas | null = null;
  let release: ReturnType<typeof setTimeout> | null = null;
  /** What `work` holds, when it is current for some paint. */
  let workPaint: StagePaint | null = null;
  /** What the display canvas holds. */
  let shown: StagePaint | null = null;
  let shownOn: HTMLCanvasElement | null = null;
  let shownEdge: StageEdge | null = null;
  /** The display's pixels with the edge drawn, while the painter draws it. */
  let edged: AnyCanvas | null = null;

  const show = (
    display: HTMLCanvasElement,
    source: AnyCanvas,
    repaint: PixelRepaint,
    edge: StageEdge | null,
  ): void => {
    const rect = regionRect(display, repaint);
    if (rect === null) return;
    if (edge === null) {
      copyRect(display, source, rect, ORIGIN);
      return;
    }
    const width = display.width + edge.at.x;
    const height = display.height + edge.at.y;
    let target = edged;
    let r = rect;
    if (target === null || target.width !== width || target.height !== height) {
      if (target !== null) emptyCanvas(target);
      target = createCanvas(width, height);
      edged = target;
      r = { x: 0, y: 0, width: display.width, height: display.height };
    }
    drawEdged(target, source, r, edge);
    copyRect(display, target, r, edge.at);
  };

  const dropWork = (): void => {
    if (release !== null) {
      clearTimeout(release);
      release = null;
    }
    if (work !== null) emptyCanvas(work);
    work = null;
    workPaint = null;
  };

  return {
    retire() {
      dropWork();
      if (edged !== null) emptyCanvas(edged);
      edged = null;
    },
    paint(display, next, edge, workPixels) {
      // Only 1:1 draws the edge; leaving it lets go of the full-resolution copy at once.
      if (edge === null && edged !== null) {
        emptyCanvas(edged);
        edged = null;
      }
      const size = next.layout.content;
      const { width, height } = size;
      if (
        display !== shownOn ||
        display.width !== width ||
        display.height !== height ||
        !sameEdge(edge, shownEdge)
      ) {
        if (display.width !== width) display.width = width;
        if (display.height !== height) display.height = height;
        shown = null;
        shownOn = display;
        shownEdge = edge;
      }
      const toDisplay = shown === null ? FULL : changedPixels(shown, next);
      shown = next;
      if (toDisplay.kind === "none") return;
      if (next.extras.length === 0 && atOrigin(next)) {
        show(display, next.under, toDisplay, edge);
        // Nothing is drawn over the cache at rest. Keep the work canvas a little in case another
        // gesture follows, then let it go rather than hold a composition-sized buffer.
        release ??= setTimeout(dropWork, RELEASE_AFTER_MS);
        return;
      }
      if (release !== null) {
        clearTimeout(release);
        release = null;
      }
      // A picture is redacted again by sampling the work canvas, and a downsample's result depends
      // on the whole canvas it reads (its mipmaps), not only on the pixels it covers. So with
      // that to do, the work canvas is exactly the composition, like the export's; otherwise it
      // only grows, within the canvas size every browser allocates and `workPixels`.
      const exact = next.redactions.length > 0 && next.extras.some(isImageLayer);
      if (
        work === null ||
        work.width < width ||
        work.height < height ||
        (work.width * work.height > workPixels &&
          (work.width !== width || work.height !== height)) ||
        (exact && (work.width !== width || work.height !== height))
      ) {
        const grown = exact ? size : grownCanvasSize(work, size, workPixels);
        dropWork();
        work = createCanvas(grown.width, grown.height);
      }
      const changed = workPaint === null ? FULL : changedPixels(workPaint, next);
      const onWork = changed.kind === "region" ? closeOver(changed.rect, next) : changed;
      if (onWork.kind !== "none") {
        paintComposition({
          ...next,
          ctx: context2d(work),
          canvas: work,
          size,
          region: onWork.kind === "region" ? onWork.rect : null,
          annotations: next.extras,
        });
      }
      workPaint = next;
      show(display, work, toDisplay, edge);
    },
  };
}
