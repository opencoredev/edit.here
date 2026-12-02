import type { ToastAction } from "@edit-here/core";

/**
 * "Download PNG" for a copy the clipboard didn't take. Saves `png`, the picture the copy
 * captured, never whatever is on screen when the button is pressed (playback moves on, edits
 * continue). When that encode failed (a crashed worker), `encodeAgain` encodes the same captured
 * picture once more; null when it can't, such as a video frame that has since gone by.
 */
export function capturedPngAction(args: {
  readonly png: Promise<Blob>;
  readonly encodeAgain: (() => Promise<Blob>) | null;
  readonly save: (png: Blob) => void;
  readonly onFailed: () => void;
}): ToastAction {
  const { png, encodeAgain, save, onFailed } = args;
  png.catch(() => undefined);
  return {
    label: "Download PNG",
    run: () => {
      void (encodeAgain === null ? png : png.catch(encodeAgain)).then(save).catch(onFailed);
    },
  };
}
