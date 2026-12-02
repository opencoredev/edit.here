import { Data } from "effect";

/** Why a file can't be opened, as `UnsupportedFileError` words it. */
export function unsupportedFileMessage(fileName: string, mimeType: string): string {
  const label = mimeType === "" ? "unknown type" : mimeType;
  return `${fileName} (${label}) is not a supported image or video.`;
}

/** The dropped or pasted file is not an image or video the editor can open. */
export class UnsupportedFileError
  extends /* @__PURE__ */ Data.TaggedError("UnsupportedFileError")<{
    readonly fileName: string;
    readonly mimeType: string;
  }>
{
  override get message(): string {
    return unsupportedFileMessage(this.fileName, this.mimeType);
  }
}
