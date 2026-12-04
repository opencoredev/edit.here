/** The slice of libheif-js's wasm build (`libheif-wasm/libheif.js`) the HEIF worker uses. */
declare module "libheif-js/libheif-wasm/libheif.js" {
  export type HeifImage = {
    /** Width after the file's rotation, mirror and crop are applied. */
    get_width(): number;
    get_height(): number;
    is_primary(): boolean;
    /** True when the alpha is premultiplied into the colors; `display` passes it through as is. */
    is_premultiplied_alpha(): boolean;
    /** Decodes to 8-bit RGBA into `target` (rotation and mirror applied); null on failure. */
    display(target: ImageData, done: (result: ImageData | null) => void): void;
    free(): void;
  };

  export type LibHeif = {
    HeifDecoder: new () => { decode(bytes: Uint8Array): HeifImage[] };
  };

  export default function createLibheif(options: {
    wasmBinary: ArrayBuffer;
    onRuntimeInitialized: () => void;
    onAbort: (reason: unknown) => void;
  }): LibHeif;
}
