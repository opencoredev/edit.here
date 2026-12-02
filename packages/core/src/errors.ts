import { Data } from "effect";

/** Why a file can't be opened, as `UnsupportedFileError` words it. */
export function unsupportedFileMessage(fileName: string, mimeType: string): string {
  const label = mimeType === "" ? "unknown type" : mimeType;
  return `${fileName} (${label}) is not a supported image or video.`;
}

/** Shown when the clipboard turns an image copy down, next to a download of the same PNG. */
export const CLIPBOARD_REFUSED =
  "The browser didn't allow copying to the clipboard. Download the PNG instead.";

/** Shown when the browser has no image clipboard at all, next to the same download. */
export const CLIPBOARD_MISSING =
  "This browser can't copy images to the clipboard. Download the PNG instead.";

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
