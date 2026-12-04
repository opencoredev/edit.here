import { scaleToFitEdge, type ImageSize, type WorkingColorSpace } from "@edit-here/core";
import { useEffect, useState } from "react";
import { sourceColor, type SourceColor } from "./source-color";

/** Longest preview edge. Big enough for a sharp stage on a 2× display, small enough to redraw per frame. */
export const PREVIEW_EDGE = 2560;

export type DecodedImage = {
  /** Full-resolution pixels, used for export. */
  readonly full: ImageBitmap;
  /** Downscaled copy for the live preview (the same bitmap when the image is small). */
  readonly preview: ImageBitmap;
  readonly size: ImageSize;
  /**
   * False when libheif decoded it because the browser can't (HEIC in Chrome or Firefox). The
   * shell couldn't draw Home's thumbnail of such a file, so the editor saves one.
   */
  readonly native: boolean;
  /** The canvas color space that holds the file's colors: sRGB, or Display P3 for wider ones. */
  readonly colorSpace: WorkingColorSpace;
};

export type ImageSourceState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly image: DecodedImage }
  | { readonly kind: "error" };

/** Decodes an image file into a full-size bitmap and a preview-sized one. */
export async function decodeImage(file: Blob, signal?: AbortSignal): Promise<DecodedImage> {
  // Decoding happens off the main thread; EXIF orientation is applied ("from-image"). A HEIC/HEIF
  // photo the browser can't read goes to libheif in a worker, whose code and wasm load only then.
  // A CMYK JPEG goes to a worker of its own that converts its inks; the browser's decode is the
  // fallback when that fails.
  let native = true;
  const source = await sourceColor(file).catch((): SourceColor => ({
    kind: "rgb",
    colorSpace: "srgb",
  }));
  const browserDecode = (): Promise<ImageBitmap> =>
    createImageBitmap(file).catch(async (cause: unknown) => {
      native = false;
      const { decodeHeifInstead } = await import("../../lib/heif-decode");
      return decodeHeifInstead({ file, cause, signal });
    });
  let full: ImageBitmap;
  let colorSpace: WorkingColorSpace;
  switch (source.kind) {
    case "rgb":
      full = await browserDecode();
      colorSpace = source.colorSpace;
      break;
    case "cmyk": {
      const converted = await import("../../lib/cmyk-decode")
        .then(({ decodeCmykJpeg }) => decodeCmykJpeg(file, signal))
        .catch((cause: unknown) => {
          if (signal?.aborted === true) throw cause;
          return null;
        });
      full = converted ?? (await browserDecode());
      colorSpace = converted === null ? "srgb" : "display-p3";
      break;
    }
    default: {
      const _exhaustive: never = source;
      return _exhaustive;
    }
  }
  if (signal?.aborted === true) {
    full.close();
    throw new DOMException("Aborted", "AbortError");
  }
  const size = { width: full.width, height: full.height };
  const scale = scaleToFitEdge(size, PREVIEW_EDGE);
  if (scale === 1) return { full, preview: full, size, native, colorSpace };
  const preview = await createImageBitmap(full, {
    resizeWidth: Math.max(1, Math.round(size.width * scale)),
    resizeHeight: Math.max(1, Math.round(size.height * scale)),
    resizeQuality: "high",
  });
  return { full, preview, size, native, colorSpace };
}

/** Frees a decoded image's bitmaps. */
export function closeDecodedImage(image: DecodedImage): void {
  image.full.close();
  if (image.preview !== image.full) image.preview.close();
}

/**
 * Decodes begun while the editor first renders, by file, until the effect takes one over. The
 * first commit and paint of a freshly loaded editor take a few hundred milliseconds on a slow
 * device, and the decode runs off the main thread meanwhile instead of starting after them.
 */
const earlyDecodes = new WeakMap<
  File,
  { readonly decoding: Promise<DecodedImage>; readonly controller: AbortController }
>();
/** Files an early decode was started for, so later renders don't start another. */
const earlyStarted = new WeakSet<File>();

function startEarlyDecode(file: File): void {
  if (earlyStarted.has(file)) return;
  earlyStarted.add(file);
  const controller = new AbortController();
  const decoding = decodeImage(file, controller.signal);
  // A failure is reported when the effect takes the decode over; until then it is handled.
  decoding.catch(() => undefined);
  earlyDecodes.set(file, { decoding, controller });
}

/** The early decode of `file`, once; later calls (a StrictMode rerun, a reopen) decode anew. */
function takeDecode(file: File, signal: AbortSignal): Promise<DecodedImage> {
  const early = earlyDecodes.get(file);
  if (early === undefined) return decodeImage(file, signal);
  earlyDecodes.delete(file);
  signal.addEventListener("abort", () => early.controller.abort(), { once: true });
  return early.decoding;
}

/** Decodes `file` once and frees the bitmaps when the file changes or the editor closes. */
export function useImageSource(file: File): ImageSourceState {
  startEarlyDecode(file);
  const [state, setState] = useState<ImageSourceState>({ kind: "loading" });
  useEffect(() => {
    const controller = new AbortController();
    let decoded: DecodedImage | null = null;
    // oxlint-disable-next-line react/set-state-in-effect -- resets for a new file before decoding
    setState({ kind: "loading" });
    takeDecode(file, controller.signal).then(
      (image) => {
        if (controller.signal.aborted) {
          closeDecodedImage(image);
          return;
        }
        decoded = image;
        setState({ kind: "ready", image });
      },
      () => {
        if (!controller.signal.aborted) setState({ kind: "error" });
      },
    );
    return () => {
      controller.abort();
      if (decoded !== null) closeDecodedImage(decoded);
    };
  }, [file]);
  return state;
}
