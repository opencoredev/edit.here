import type { ToastJobAction } from "@edit-here/core";
import { untilAborted } from "./abortable";

/**
 * "Download PNG" for a copy the clipboard didn't take. Saves `png`, the picture the copy
 * captured, never whatever is on screen when the button is pressed (playback moves on, edits
 * continue). When that encode failed (a crashed worker), `encodeAgain` encodes the same captured
 * picture once more; null when it can't, such as a video frame that has since gone by. The shell
 * runs it as a job: once its signal aborts, nothing is saved or reported.
 */
export function capturedPngAction(args: {
  readonly png: Promise<Blob>;
  readonly encodeAgain: ((signal: AbortSignal) => Promise<Blob>) | null;
  readonly save: (png: Blob) => void;
  readonly onFailed: () => void;
}): ToastJobAction {
  const { png, encodeAgain, save, onFailed } = args;
  png.catch(() => undefined);
  return {
    label: "Download PNG",
    run: (signal) =>
      untilAborted(encodeAgain === null ? png : png.catch(() => encodeAgain(signal)), signal)
        .then((blob) => {
          if (!signal.aborted) save(blob);
        })
        .catch(() => {
          if (!signal.aborted) onFailed();
        }),
  };
}
