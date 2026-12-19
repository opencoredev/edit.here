import { useEffect, useState } from "react";
import type { DecodedImage } from "./use-image-source";

/** PNGs of photos only libheif decodes, by image, so opening Crop again doesn't encode again. */
const pngs = new WeakMap<DecodedImage, Promise<Blob>>();

async function previewPng(image: DecodedImage): Promise<Blob> {
  const canvas = new OffscreenCanvas(image.preview.width, image.preview.height);
  const ctx = canvas.getContext(
    "2d",
    image.colorSpace === "srgb" ? undefined : { colorSpace: image.colorSpace },
  );
  if (ctx === null) throw new Error("No 2D canvas.");
  ctx.drawImage(image.preview, 0, 0);
  return canvas.convertToBlob({ type: "image/png" });
}

/**
 * The picture the cropper loads: `file` itself, or, for a photo the browser can't read (HEIC in
 * Chrome or Firefox), a PNG of its decoded preview, already upright. The crop is a fraction of the
 * picture, so the preview's size is enough. Null while that PNG is being made.
 */
export function useCropSource(file: File, image: DecodedImage, active: boolean): Blob | null {
  const [made, setMade] = useState<{ readonly image: DecodedImage; readonly blob: Blob } | null>(
    null,
  );
  useEffect(() => {
    if (!active || image.native) return;
    let cancelled = false;
    let png = pngs.get(image);
    if (png === undefined) {
      png = previewPng(image);
      pngs.set(image, png);
    }
    // When no PNG can be made, the cropper gets the file and reports that it can't load it.
    void png.then(
      (blob) => {
        if (!cancelled) setMade({ image, blob });
      },
      () => {
        if (!cancelled) setMade({ image, blob: file });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [active, file, image]);
  if (image.native) return file;
  return made?.image === image ? made.blob : null;
}
