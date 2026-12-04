/**
 * Renders and encodes image exports off the main thread, so the page keeps drawing while a large
 * export rasterizes and encodes. Only the editor (`export-client.ts`) talks to this dedicated
 * worker, so its messages are the protocol's types.
 */
import { decodeHere } from "./decode";
import { TEXT_FONT_FACES, type ExportRequest, type ExportResponse } from "./export-protocol";
import { exportWithSources, sourceBitmaps } from "./export-source";

let textFont: Promise<boolean> | null = null;

/** Loads the text faces into this worker's font set once; false where workers have no fonts. */
function loadTextFont(): Promise<boolean> {
  textFont ??= (async () => {
    const fonts: unknown = Reflect.get(self, "fonts");
    if (typeof FontFace === "undefined" || !(fonts instanceof FontFaceSet)) return false;
    const faces = TEXT_FONT_FACES.map(
      (font) => new FontFace(font.family, font.source, font.descriptors),
    );
    await Promise.all(faces.map((face) => face.load()));
    for (const face of faces) fonts.add(face);
    return true;
  })().catch(() => {
    textFont = null;
    return false;
  });
  return textFont;
}

async function handle(request: ExportRequest): Promise<ExportResponse> {
  const { id } = request;
  try {
    if (typeof OffscreenCanvas === "undefined") return { id, kind: "unsupported" };
    const hasText = request.state.annotations.some((annotation) => annotation.kind === "text");
    if (hasText && !(await loadTextFont())) return { id, kind: "unsupported" };
    // Stopping this worker stops its decodes, so it decodes where it runs.
    const blob = await exportWithSources(
      {
        source: request.source,
        sourceSize: request.sourceSize,
        state: request.state,
        layers: new Map(request.layers),
        format: request.format,
      },
      undefined,
      decodeHere,
    );
    return { id, kind: "done", blob };
  } catch (cause) {
    return {
      id,
      kind: "failed",
      message: cause instanceof Error ? cause.message : "The image could not be exported.",
    };
  } finally {
    for (const bitmap of sourceBitmaps([request.source, ...request.layers.map(([, s]) => s)])) {
      bitmap.close();
    }
  }
}

self.addEventListener("message", (event: MessageEvent<ExportRequest>) => {
  void handle(event.data).then((response) => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a worker posts to its page; there is no origin to name
    self.postMessage(response);
  });
});
