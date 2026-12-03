import {
  CLIPBOARD_REFUSED,
  cropToPixels,
  getActiveCrop,
  orientedFrameSize,
  type ToastJobAction,
  type VideoDocumentState,
} from "@edit-here/core";
import { handOffUnlessAborted } from "../../lib/abortable";

const HAVE_CURRENT_DATA = 2;

/** True once the video has a decoded frame to draw; its size alone arrives before any picture. */
export function frameReadyToCopy(
  video: Pick<HTMLVideoElement, "videoWidth" | "readyState">,
): boolean {
  return video.videoWidth > 0 && video.readyState >= HAVE_CURRENT_DATA;
}

/**
 * The video's current frame as a PNG, turned, then mirrored, then cropped: the same order as the
 * export. A fresh canvas encode, so nothing from the source file comes along. Null when the
 * browser has no 2D canvas.
 */
export function encodeFramePng(
  video: HTMLVideoElement,
  state: VideoDocumentState,
): Promise<Blob> | null {
  const source = { width: video.videoWidth, height: video.videoHeight };
  const turned = orientedFrameSize(source, state.rotation);
  const full = document.createElement("canvas");
  full.width = turned.width;
  full.height = turned.height;
  const fullCtx = full.getContext("2d");
  if (fullCtx === null) return null;
  fullCtx.translate(turned.width / 2, turned.height / 2);
  if (state.flipX) fullCtx.scale(-1, 1);
  fullCtx.rotate((state.rotation * Math.PI) / 180);
  fullCtx.drawImage(video, -source.width / 2, -source.height / 2, source.width, source.height);
  const crop = getActiveCrop(state);
  const px =
    crop === null ? { left: 0, top: 0, ...turned } : cropToPixels({ rect: crop, frame: turned });
  const canvas = document.createElement("canvas");
  canvas.width = px.width;
  canvas.height = px.height;
  canvas
    .getContext("2d")
    ?.drawImage(full, px.left, px.top, px.width, px.height, 0, 0, px.width, px.height);
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob === null ? reject(new Error("PNG encoding failed.")) : resolve(blob)),
      "image/png",
    );
  });
}

/**
 * Puts an encoded frame on the clipboard and says how it went. Settles the way the shell's `copy`
 * contract asks: resolves once the clipboard took the PNG, rejects (after the error toast, which
 * offers `fallback`) when it did not, so the shell counts only copies that landed. A copy
 * cancelled through `signal` rejects without a word.
 */
export function writeFrameToClipboard<Item>(args: {
  readonly png: Promise<Blob>;
  readonly clipboard: { write(items: Item[]): Promise<void> };
  readonly toItem: (png: Promise<Blob>) => Item;
  readonly fallback: ToastJobAction;
  readonly onStatus: (message: string, tone: "success" | "error", action?: ToastJobAction) => void;
  readonly signal: AbortSignal;
  /** Called as the PNG goes to the clipboard, when the copy can no longer be cancelled. */
  readonly onHandOff: () => void;
}): Promise<void> {
  const { signal } = args;
  const png = handOffUnlessAborted(args.png, signal, args.onHandOff);
  return args.clipboard.write([args.toItem(png)]).then(
    () => {
      signal.throwIfAborted();
      args.onStatus("Frame copied as PNG.", "success");
    },
    (cause: unknown) => {
      signal.throwIfAborted();
      args.onStatus(CLIPBOARD_REFUSED, "error", args.fallback);
      throw cause;
    },
  );
}
