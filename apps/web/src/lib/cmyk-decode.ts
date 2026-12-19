import type { CmykRequest, CmykResponse } from "./cmyk-worker";

/** How long a decode may take before it is given up. */
const DECODE_DEADLINE_MS = 60_000;

function aborted(): DOMException {
  return new DOMException("Aborted", "AbortError");
}

/** Decodes a CMYK JPEG in a worker into a Display P3 bitmap, upright as its EXIF says. */
export async function decodeCmykJpeg(
  file: Blob,
  signal: AbortSignal | undefined,
): Promise<ImageBitmap> {
  const bytes = await file.arrayBuffer();
  if (signal?.aborted === true) throw aborted();
  const worker = new Worker(new URL("./cmyk-worker.ts", import.meta.url), {
    type: "module",
    name: "cmyk-decode",
  });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const onAbort = { handler: (): void => undefined };
  try {
    return await new Promise<ImageBitmap>((resolve, reject) => {
      deadline = setTimeout(
        () => reject(new Error("The CMYK decoder took too long.")),
        DECODE_DEADLINE_MS,
      );
      onAbort.handler = () => reject(aborted());
      signal?.addEventListener("abort", onAbort.handler, { once: true });
      worker.addEventListener("message", (event: MessageEvent<CmykResponse>) => {
        const response = event.data;
        switch (response.kind) {
          case "decoded":
            resolve(response.bitmap);
            return;
          case "failed":
            reject(new Error(response.message));
            return;
          default: {
            const _exhaustive: never = response;
            return _exhaustive;
          }
        }
      });
      worker.addEventListener("error", () => reject(new Error("The CMYK decoder didn't start.")));
      worker.addEventListener("messageerror", () =>
        reject(new Error("This CMYK JPEG couldn't be decoded.")),
      );
      const request: CmykRequest = { bytes };
      worker.postMessage(request, [bytes]);
    });
  } finally {
    signal?.removeEventListener("abort", onAbort.handler);
    clearTimeout(deadline);
    worker.terminate();
  }
}
