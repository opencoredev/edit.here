/**
 * Decodes CMYK JPEGs with jpeg-js and converts their inks to Display P3 through the embedded
 * profile. Browsers can't be trusted with these: Chrome folds black into the other inks before it
 * applies the profile, then clips to sRGB. Only `cmyk-decode.ts` talks to this worker.
 */
import {
  cmykToDisplayP3,
  jpegOrientation,
  readColorDeclaration,
  type ExifOrientation,
} from "@edit-here/core";
import jpeg from "jpeg-js/lib/decoder.js";

export type CmykRequest = { readonly bytes: ArrayBuffer };

export type CmykResponse =
  | { readonly kind: "decoded"; readonly bitmap: ImageBitmap }
  | { readonly kind: "failed"; readonly message: string };

/** jpeg-js's default ceilings, stated so a patch to its defaults can't raise them. */
const MAX_MEGAPIXELS = 100;
const MAX_MEMORY_BYTES = 512 << 20;

/** The canvas transform that shows a picture of `width` by `height` the right way up. */
function orient(
  orientation: ExifOrientation,
  width: number,
  height: number,
): { readonly size: readonly [number, number]; readonly matrix: readonly number[] } {
  switch (orientation) {
    case 1:
      return { size: [width, height], matrix: [1, 0, 0, 1, 0, 0] };
    case 2:
      return { size: [width, height], matrix: [-1, 0, 0, 1, width, 0] };
    case 3:
      return { size: [width, height], matrix: [-1, 0, 0, -1, width, height] };
    case 4:
      return { size: [width, height], matrix: [1, 0, 0, -1, 0, height] };
    case 5:
      return { size: [height, width], matrix: [0, 1, 1, 0, 0, 0] };
    case 6:
      return { size: [height, width], matrix: [0, 1, -1, 0, height, 0] };
    case 7:
      return { size: [height, width], matrix: [0, -1, -1, 0, height, width] };
    case 8:
      return { size: [height, width], matrix: [0, -1, 1, 0, 0, width] };
    default: {
      const _exhaustive: never = orientation;
      return _exhaustive;
    }
  }
}

export async function decode(buffer: ArrayBuffer): Promise<ImageBitmap> {
  const bytes = new Uint8Array(buffer);
  const declaration = readColorDeclaration(bytes);
  const convert = declaration.kind === "icc" ? cmykToDisplayP3(declaration.profile) : null;
  if (convert === null) throw new Error("This JPEG has no CMYK profile to convert with.");
  const image = new jpeg.JpegImage();
  image.opts = {
    colorTransform: undefined,
    tolerantDecoding: true,
    maxResolutionInMP: MAX_MEGAPIXELS,
  };
  jpeg.JpegImage.resetMaxMemoryUsage(MAX_MEMORY_BYTES);
  image.parse(bytes);
  if (image.components.length !== 4) throw new Error("This JPEG isn't CMYK.");
  const { width, height } = image;
  const pixels = new ImageData(width, height, { colorSpace: "display-p3" });
  convert(image.getData(width, height), pixels.data);
  const upright = await createImageBitmap(pixels);
  const orientation = jpegOrientation(bytes);
  if (orientation === 1) return upright;
  const { size, matrix } = orient(orientation, width, height);
  const canvas = new OffscreenCanvas(size[0], size[1]);
  const context = canvas.getContext("2d", { colorSpace: "display-p3" });
  if (context === null) throw new Error("This JPEG couldn't be turned upright.");
  const [a, b, c, d, e, f] = matrix;
  context.setTransform(a!, b!, c!, d!, e!, f!);
  context.drawImage(upright, 0, 0);
  upright.close();
  return canvas.transferToImageBitmap();
}

self.addEventListener("message", (event: MessageEvent<CmykRequest>) => {
  void decode(event.data.bytes).then(
    (bitmap) => {
      const response: CmykResponse = { kind: "decoded", bitmap };
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker posts to its page; there is no origin to name
      self.postMessage(response, { transfer: [bitmap] });
    },
    (cause: unknown) => {
      const response: CmykResponse = {
        kind: "failed",
        message: cause instanceof Error ? cause.message : "This CMYK JPEG couldn't be decoded.",
      };
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker posts to its page; there is no origin to name
      self.postMessage(response);
    },
  );
});
