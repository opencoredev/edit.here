import { scaleToFitEdge, type ImageSize } from "@edit-here/core";
import { useEffect, useState } from "react";
import {
  headerSize,
  isLargePhoto,
  readImageHeader,
  type ImageHeader,
} from "../../lib/image-header";
import type { ExportSource } from "./export-source";

/** Longest preview edge. Big enough for a sharp stage on a 2× display, small enough to redraw per frame. */
export const PREVIEW_EDGE = 2560;

export type DecodedImage = {
  /**
   * What an export draws: the file for a large JPEG or PNG in a browser that limits canvases,
   * decoded again only while exporting, otherwise the full-resolution bitmap.
   */
  readonly source: ExportSource;
  /** Downscaled copy for the live preview (the source's bitmap when the image is small). */
  readonly preview: ImageBitmap;
  readonly size: ImageSize;
  /**
   * False when libheif decoded it because the browser can't (HEIC in Chrome or Firefox). The
   * shell couldn't draw Home's thumbnail of such a file, so the editor saves one.
   */
  readonly native: boolean;
};

export type ImageSourceState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly image: DecodedImage }
  | { readonly kind: "error" };

function abortedError(): DOMException {
  return new DOMException("Aborted", "AbortError");
}

/** A large photo decodes straight to its preview, so the page never holds it at full size. */
async function decodeLargePhoto(
  file: Blob,
  header: ImageHeader,
  signal: AbortSignal | undefined,
): Promise<DecodedImage> {
  const size = headerSize(header);
  const scale = scaleToFitEdge(size, PREVIEW_EDGE);
  const preview = await createImageBitmap(file, {
    resizeWidth: Math.max(1, Math.round(size.width * scale)),
    resizeHeight: Math.max(1, Math.round(size.height * scale)),
    resizeQuality: "high",
  });
  if (signal?.aborted === true) {
    preview.close();
    throw abortedError();
  }
  return { source: { kind: "file", file, header }, preview, size, native: true };
}

/**
 * Whether this browser limits canvases the way phones do (iOS Safari: 16.7 MP each and a few
 * hundred MB in all), so a large photo must export in strips. An iPad asking for desktop sites
 * reports a Mac user agent and is told apart by its touch points. Other browsers, desktops with
 * little memory included, decode a large photo whole, as they do a small one, which exports
 * faster.
 */
function limitsCanvases(): boolean {
  if (typeof navigator === "undefined") return false;
  const { userAgent, maxTouchPoints } = navigator;
  if (/iPhone|iPad|iPod|Android/.test(userAgent)) return true;
  return /Macintosh/.test(userAgent) && maxTouchPoints > 1;
}

function sameSize(a: ImageSize, b: ImageSize): boolean {
  return a.width === b.width && a.height === b.height;
}

/**
 * Decodes an image file into what an export draws and a preview-sized bitmap: a large JPEG or PNG
 * stays a file in a browser that limits canvases, anything else is decoded at full size (there
 * keeping its JPEG or PNG, which an export in strips reads instead).
 */
export async function decodeImage(file: Blob, signal?: AbortSignal): Promise<DecodedImage> {
  // A file whose start can't be read decodes the usual way, which reports the failure.
  const header = await readImageHeader(file).catch(() => null);
  const limited = limitsCanvases();
  if (header !== null && isLargePhoto(header) && limited) {
    return decodeLargePhoto(file, header, signal);
  }
  // Decoding happens off the main thread; EXIF orientation is applied ("from-image"). A HEIC/HEIF
  // photo the browser can't read goes to libheif in a worker, whose code and wasm load only then.
  let native = true;
  const full = await createImageBitmap(file).catch(async (cause: unknown) => {
    native = false;
    const { decodeHeifInstead } = await import("../../lib/heif-decode");
    return decodeHeifInstead({ file, cause, signal });
  });
  if (signal?.aborted === true) {
    full.close();
    throw abortedError();
  }
  const size = { width: full.width, height: full.height };
  const scale = scaleToFitEdge(size, PREVIEW_EDGE);
  const fromFile =
    limited && native && header !== null && sameSize(headerSize(header), size)
      ? ({ kind: "file", file, header } as const)
      : undefined;
  const source = { kind: "bitmap", bitmap: full, file: fromFile } as const;
  if (scale === 1) return { source, preview: full, size, native };
  const preview = await createImageBitmap(full, {
    resizeWidth: Math.max(1, Math.round(size.width * scale)),
    resizeHeight: Math.max(1, Math.round(size.height * scale)),
    resizeQuality: "high",
  });
  return { source, preview, size, native };
}

/** Frees a decoded image's bitmaps. */
export function closeDecodedImage(image: DecodedImage): void {
  image.preview.close();
  const { source } = image;
  if (source.kind === "bitmap" && source.bitmap !== image.preview) source.bitmap.close();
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
