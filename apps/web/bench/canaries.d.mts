export declare const CANARY: Readonly<Record<string, string>>;
/** Metadata containers present in an image, by format (`png:tEXt`, `jpeg:exif`, ...). */
export declare function imageMetadataBlocks(bytes: Uint8Array): string[];
/** The description of each embedded ICC profile. */
export declare function iccDescriptions(bytes: Uint8Array): string[];
/** Every seeded value or metadata block that survives in `bytes`; empty when the file is clean. */
export declare function findLeaks(bytes: Uint8Array): string[];
