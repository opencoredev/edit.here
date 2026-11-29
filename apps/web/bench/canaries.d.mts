export declare const CANARY: Readonly<Record<string, string>>;
/** Metadata containers present in an image, by format (`png:tEXt`, `jpeg:exif`, ...). */
export declare function imageMetadataBlocks(bytes: Uint8Array): string[];
/** The description of each embedded ICC profile. */
export declare function iccDescriptions(bytes: Uint8Array): string[];
/** Each ICC profile embedded in a PNG, JPEG or WebP. */
export declare function iccPayloads(bytes: Uint8Array): Uint8Array[];
/**
 * Every seeded value or metadata block that survives in `bytes`; empty when the file is clean.
 * ICC profiles count unless they equal one of `allowedIcc`.
 */
export declare function findLeaks(
  bytes: Uint8Array,
  options?: { readonly allowedIcc?: readonly Uint8Array[] },
): string[];
