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

/** Reading or decoding a supported file failed. */
export class FileLoadError
  extends /* @__PURE__ */ Data.TaggedError("FileLoadError")<{
    readonly fileName: string;
    readonly reason: string;
  }>
{
  override get message(): string {
    return `Could not load ${this.fileName}: ${this.reason}`;
  }
}

/** Rendering or encoding the edited output failed. */
export class ExportError
  extends /* @__PURE__ */ Data.TaggedError("ExportError")<{
    readonly format: string;
    readonly reason: string;
  }>
{
  override get message(): string {
    return `Export to ${this.format} failed: ${this.reason}`;
  }
}

/** An edit was requested that does not apply to the current document. */
export class InvalidOperationError
  extends /* @__PURE__ */ Data.TaggedError("InvalidOperationError")<{
    readonly operation: string;
    readonly reason: string;
  }>
{
  override get message(): string {
    return `${this.operation}: ${this.reason}`;
  }
}

export type EditorError =
  | UnsupportedFileError
  | FileLoadError
  | ExportError
  | InvalidOperationError;
