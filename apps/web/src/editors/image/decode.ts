/**
 * Decoding a file, or a region of it, into a bitmap: how an export reads its pictures. On the page
 * an export decodes in a worker (`decode-client.ts`), since the browser can't stop a decode it
 * has started there.
 */
import type { ImageSize, PixelRect } from "@edit-here/core";

/** Decodes `file`, or `rect` of its stored pixels, scaled to `size` when given. */
export type Decode = (file: Blob, rect?: PixelRect, size?: ImageSize) => Promise<ImageBitmap>;

/** Decodes where it is called; nothing short of stopping the worker it runs in stops it. */
export const decodeHere: Decode = (file, rect, size) => {
  const resize =
    size === undefined
      ? undefined
      : ({
          resizeWidth: size.width,
          resizeHeight: size.height,
          resizeQuality: "high",
        } as const);
  if (rect === undefined) {
    return resize === undefined ? createImageBitmap(file) : createImageBitmap(file, resize);
  }
  return resize === undefined
    ? createImageBitmap(file, rect.x, rect.y, rect.width, rect.height)
    : createImageBitmap(file, rect.x, rect.y, rect.width, rect.height, resize);
};

/** A decode the page asks of its decode worker (`decode-worker.ts`). */
export type DecodeRequest = {
  readonly id: number;
  readonly file: Blob;
  readonly rect: PixelRect | undefined;
  readonly size: ImageSize | undefined;
};

export type DecodeResponse =
  /** The bitmap is transferred to the page, which closes it. */
  | { readonly id: number; readonly kind: "done"; readonly bitmap: ImageBitmap }
  | { readonly id: number; readonly kind: "failed" };
