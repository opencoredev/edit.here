/**
 * Planning for exports drawn in horizontal strips, so no canvas or bitmap ever holds the whole
 * picture: which output rows each strip draws, and which pixels of the file it reads.
 *
 * Spaces, besides those in "geometry.ts":
 * - stored: the pixels as the file stores them, before its EXIF orientation. A browser decodes
 *   with that orientation applied, which gives the source space; an export that reads only a
 *   region of the file reads it in stored pixels and orients it itself.
 */
import { orientationMatrix, type ImageOrientation, type ImageSize } from "./geometry";
import { baseRectInContent, type ImageLayout, type PixelRect } from "./layout";

/** A 2D affine transform as a canvas takes it: x' = a·x + c·y + e, y' = b·x + d·y + f. */
export type Affine = readonly [number, number, number, number, number, number];

/** outer after inner: maps p to outer(inner(p)), like ctx.transform(inner) under outer. */
export function composeAffine(outer: Affine, inner: Affine): Affine {
  const [a, b, c, d, e, f] = outer;
  const [a2, b2, c2, d2, e2, f2] = inner;
  return [
    a * a2 + c * b2,
    b * a2 + d * b2,
    a * c2 + c * d2,
    b * c2 + d * d2,
    a * e2 + c * f2 + e,
    b * e2 + d * f2 + f,
  ];
}

export function invertAffine(m: Affine): Affine {
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c;
  return [d / det, -b / det, -c / det, a / det, (c * f - d * e) / det, (b * e - a * f) / det];
}

/** The bounding box of rect mapped through m. */
export function affineRectBounds(m: Affine, rect: PixelRect): PixelRect {
  const [a, b, c, d, e, f] = m;
  const corners = [
    [rect.x, rect.y],
    [rect.x + rect.width, rect.y],
    [rect.x, rect.y + rect.height],
    [rect.x + rect.width, rect.y + rect.height],
  ] as const;
  const xs = corners.map(([x, y]) => a * x + c * y + e);
  const ys = corners.map(([x, y]) => b * x + d * y + f);
  const x0 = Math.min(...xs);
  const y0 = Math.min(...ys);
  return { x: x0, y: y0, width: Math.max(...xs) - x0, height: Math.max(...ys) - y0 };
}

/**
 * The orientation an EXIF Orientation tag (1 to 8) applies to the stored pixels, as a mirror
 * then a clockwise turn. Any other value means none.
 */
export function exifOrientation(tag: number): ImageOrientation {
  switch (tag) {
    case 2:
      return { rotation: 0, flipX: true };
    case 3:
      return { rotation: 180, flipX: false };
    case 4:
      return { rotation: 180, flipX: true };
    case 5:
      return { rotation: 270, flipX: true };
    case 6:
      return { rotation: 90, flipX: false };
    case 7:
      return { rotation: 90, flipX: true };
    case 8:
      return { rotation: 270, flipX: false };
    default:
      return { rotation: 0, flipX: false };
  }
}

/**
 * Maps source pixels (the decoded, EXIF-oriented image of sourceSize) onto the composition
 * canvas, the way the base image is drawn: oriented by the document, cropped, then placed.
 */
export function sourceToContentAffine(args: {
  readonly layout: ImageLayout;
  readonly geometry: ImageOrientation;
  readonly sourceSize: ImageSize;
}): Affine {
  const { layout } = args;
  const base = baseRectInContent(layout);
  const sx = base.width / layout.cropPixels.width;
  const sy = base.height / layout.cropPixels.height;
  const place: Affine = [
    sx,
    0,
    0,
    sy,
    base.x - layout.cropPixels.x * sx,
    base.y - layout.cropPixels.y * sy,
  ];
  return composeAffine(place, orientationMatrix(args.geometry, args.sourceSize));
}

/**
 * The whole pixels of an image of size that drawing through toCanvas can sample inside rect
 * (canvas pixels): its preimage rounded out by a pixel for filtering, clipped to the image.
 * Null when none.
 */
export function pixelsDrawnInto(args: {
  readonly toCanvas: Affine;
  readonly rect: PixelRect;
  readonly size: ImageSize;
}): PixelRect | null {
  const back = affineRectBounds(invertAffine(args.toCanvas), args.rect);
  const x0 = Math.max(0, Math.floor(back.x) - 1);
  const y0 = Math.max(0, Math.floor(back.y) - 1);
  const x1 = Math.min(args.size.width, Math.ceil(back.x + back.width) + 1);
  const y1 = Math.min(args.size.height, Math.ceil(back.y + back.height) + 1);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Rows top (inclusive) to bottom (exclusive). */
export type RowSpan = { readonly top: number; readonly bottom: number };

/** Splits height rows into strips of maxRows (at least one), the last holding the rest. */
export function planStrips(args: { readonly height: number; readonly maxRows: number }): RowSpan[] {
  const rows = Math.max(1, Math.floor(args.maxRows));
  const strips: RowSpan[] = [];
  for (let top = 0; top < args.height; top += rows) {
    strips.push({ top, bottom: Math.min(args.height, top + rows) });
  }
  return strips;
}
