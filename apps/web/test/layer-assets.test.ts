import { createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterAll, describe, expect, it, vi } from "vitest";

await vi.hoisted(async () => {
  // happy-dom, set up from this package rather than by a `@vitest-environment` comment, which
  // resolves it from vitest's own install and so needs it in that commit's lockfile.
  const [{ GlobalWindow }, { populateGlobal }] = await Promise.all([
    import("happy-dom"),
    import("vitest/runtime"),
  ]);
  const window = new GlobalWindow({ url: "http://localhost:3000", console: globalThis.console });
  populateGlobal(globalThis, window, { bindFunctions: true });
});

const { useLayerAssets } = await import("../src/editors/image/use-layer-assets");

/** A decoded bitmap as the hook sees it, resolved on a later task like the browser's decoder. */
function fakeBitmap(): ImageBitmap {
  return { width: 4, height: 3, close: () => {} } as unknown as ImageBitmap;
}
vi.stubGlobal(
  "createImageBitmap",
  () => new Promise((resolve) => setTimeout(() => resolve(fakeBitmap()), 5)),
);
afterAll(() => vi.unstubAllGlobals());

describe("restoring saved picture layers", () => {
  it("reports no error under StrictMode when the first, canceled restore gives up", async () => {
    const errors: string[] = [];
    const restored: string[][] = [];
    const initial = new Map([
      ["layer-1", new File([new Uint8Array(8)], "dog.png", { type: "image/png" })],
    ]);
    function Probe() {
      const { assets } = useLayerAssets(initial, (message) => errors.push(message));
      restored.push([...assets.keys()]);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    flushSync(() => root.render(createElement(StrictMode, null, createElement(Probe))));
    await vi.waitFor(() => expect(restored.at(-1)).toEqual(["layer-1"]), { timeout: 2000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    root.unmount();
    expect(errors).toEqual([]);
  });

  it("still reports a layer that can't be decoded", async () => {
    vi.stubGlobal("createImageBitmap", () =>
      Promise.reject(new DOMException("bad", "InvalidStateError")),
    );
    const errors: string[] = [];
    const initial = new Map([
      ["layer-1", new File([new Uint8Array(8)], "broken.png", { type: "image/png" })],
    ]);
    function Probe() {
      useLayerAssets(initial, (message) => errors.push(message));
      return null;
    }
    const root = createRoot(document.createElement("div"));
    flushSync(() => root.render(createElement(StrictMode, null, createElement(Probe))));
    await vi.waitFor(() => expect(errors).toEqual(["Could not restore broken.png."]), {
      timeout: 2000,
    });
    root.unmount();
  });
});
