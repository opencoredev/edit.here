/**
 * Decodes HEIC/HEIF photos with libheif (LGPL-3.0, a separate self-hosted .wasm) for browsers that
 * can't read them. Each decode gets a fresh worker, terminated after, so libheif's memory goes with
 * it. Only `heif-decode.ts` talks to this worker.
 */
import { heifSizeFits, readColorDeclaration, workingColorSpace } from "@edit-here/core";
import createLibheif, { type HeifImage, type LibHeif } from "libheif-js/libheif-wasm/libheif.js";
import wasmUrl from "libheif-js/libheif-wasm/libheif.wasm?url";
import { taggedPng, type PngColorTag } from "./tagged-png";

export type HeifRequest = { readonly bytes: ArrayBuffer };

export type HeifResponse =
  | { readonly kind: "decoded"; readonly bitmap: ImageBitmap }
  | { readonly kind: "failed"; readonly message: string };

async function loadLibheif(): Promise<LibHeif> {
  const response = await fetch(wasmUrl);
  if (!response.ok) throw new Error(`The HEIF decoder didn't load (${response.status}).`);
  const wasmBinary = await response.arrayBuffer();
  return new Promise((resolve, reject) => {
    let lib: LibHeif | null = null;
    let ready = false;
    lib = createLibheif({
      wasmBinary,
      onRuntimeInitialized: () => {
        ready = true;
        if (lib !== null) resolve(lib);
      },
      onAbort: (reason) => reject(new Error(`The HEIF decoder stopped: ${String(reason)}`)),
    });
    if (ready) resolve(lib);
  });
}

function display(image: HeifImage): Promise<ImageData> {
  const target = new ImageData(image.get_width(), image.get_height());
  return new Promise((resolve, reject) => {
    image.display(target, (result) => {
      if (result === null) reject(new Error("This HEIF image couldn't be decoded."));
      else resolve(result);
    });
  });
}

/**
 * The color space libheif's pixels are in, when it reaches past sRGB. libheif converts YCbCr to RGB
 * but leaves the primaries as the photo declares them; untagged, they would show as sRGB.
 */
function wideColorTag(bytes: Uint8Array): PngColorTag | null {
  const declaration = readColorDeclaration(bytes);
  switch (declaration.kind) {
    case "icc":
    case "cicp":
      return workingColorSpace(declaration) === "srgb" ? null : declaration;
    case "none":
    case "srgb":
    case "chromaticities":
    case "deflated-icc":
      return null;
    default: {
      const _exhaustive: never = declaration;
      return _exhaustive;
    }
  }
}

/** Turns premultiplied RGBA into the straight alpha ImageData holds, in place. */
function unpremultiply(data: Uint8ClampedArray): void {
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3]!;
    if (alpha === 0 || alpha === 255) continue;
    for (let c = i; c < i + 3; c++) data[c] = Math.round((data[c]! * 255) / alpha);
  }
}

export async function decode(bytes: ArrayBuffer): Promise<ImageBitmap> {
  const lib = await loadLibheif();
  const images = new lib.HeifDecoder().decode(new Uint8Array(bytes));
  try {
    // The primary item is the photo; bursts and multi-image files list others first.
    const image = images.find((candidate) => candidate.is_primary()) ?? images[0];
    if (image === undefined) throw new Error("This HEIF file holds no image.");
    if (!heifSizeFits({ width: image.get_width(), height: image.get_height() })) {
      throw new Error("This HEIF photo is too large to open.");
    }
    const pixels = await display(image);
    if (image.is_premultiplied_alpha()) unpremultiply(pixels.data);
    const tag = wideColorTag(new Uint8Array(bytes));
    if (tag === null) return await createImageBitmap(pixels);
    return await createImageBitmap(await taggedPng(pixels, tag));
  } finally {
    for (const image of images) image.free();
  }
}

self.addEventListener("message", (event: MessageEvent<HeifRequest>) => {
  void decode(event.data.bytes).then(
    (bitmap) => {
      const response: HeifResponse = { kind: "decoded", bitmap };
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker posts to its page; there is no origin to name
      self.postMessage(response, { transfer: [bitmap] });
    },
    (cause: unknown) => {
      const response: HeifResponse = {
        kind: "failed",
        message: cause instanceof Error ? cause.message : "This HEIF image couldn't be decoded.",
      };
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker posts to its page; there is no origin to name
      self.postMessage(response);
    },
  );
});
