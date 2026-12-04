/**
 * Decodes files for an export drawn on the page (`decode-client.ts`), so that cancelling the
 * export stops a decode the browser is in the middle of: the page stops this worker.
 */
import { decodeHere, type DecodeRequest, type DecodeResponse } from "./decode";

async function handle(request: DecodeRequest): Promise<DecodeResponse> {
  const { id } = request;
  try {
    return { id, kind: "done", bitmap: await decodeHere(request.file, request.rect, request.size) };
  } catch {
    return { id, kind: "failed" };
  }
}

self.addEventListener("message", (event: MessageEvent<DecodeRequest>) => {
  void handle(event.data).then((response) => {
    const transfer = response.kind === "done" ? [response.bitmap] : [];
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker posts to its page; there is no origin to name
    self.postMessage(response, { transfer });
  });
});
