/**
 * jpeg-js's decoder module, patched (patches/jpeg-js@0.4.4.patch) to export its decoder class: the
 * CMYK worker needs the raw ink samples, which `decode` only hands out folded into RGB.
 */
declare module "jpeg-js/lib/decoder.js" {
  type JpegImage = {
    opts: {
      readonly colorTransform: boolean | undefined;
      readonly tolerantDecoding: boolean;
      readonly maxResolutionInMP: number;
    };
    readonly width: number;
    readonly height: number;
    readonly components: readonly unknown[];
    /** Adobe's APP14 segment, which 4-component files need. */
    readonly adobe: { readonly transformCode: number } | null;
    parse(bytes: Uint8Array): void;
    /** One byte a sample, components interleaved; CMYK comes back as ink amounts (0 is none). */
    getData(width: number, height: number): Uint8Array;
  };

  const decode: {
    readonly JpegImage: {
      new (): JpegImage;
      /** Resets the decoder's allocation budget, in bytes. */
      resetMaxMemoryUsage(bytes: number): void;
    };
  };
  export default decode;
}
