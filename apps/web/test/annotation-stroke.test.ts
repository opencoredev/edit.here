import { createImageDocument, type ImageDocumentState } from "@edit-here/core";
import { GlobalWindow } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { AnnotationOverlay } from "../src/editors/image/AnnotationOverlay";
import { createCanvasDraftStore } from "../src/editors/image/canvas-draft";

afterEach(() => vi.unstubAllGlobals());

it.each(["highlighter", "pen"] as const)("keeps a quick %s stroke through release", (tool) => {
  const dom = new GlobalWindow();
  vi.stubGlobal("window", dom);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("ResizeObserver", dom.ResizeObserver);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const source = { width: 100, height: 100 };
  const base = { ...createImageDocument(source), tool };
  const draft = createCanvasDraftStore();
  const onCommit = vi.fn<(state: ImageDocumentState) => void>();
  try {
    act(() => {
      root.render(
        createElement(AnnotationOverlay, {
          tool,
          source,
          base,
          shown: base,
          draft,
          onCommit,
          onSelect: () => {},
        }),
      );
    });
    const surface = container.querySelector("[data-draw-surface]");
    if (!surface?.parentElement) throw new Error("missing drawing surface");
    surface.parentElement.getBoundingClientRect = () => new window.DOMRect(0, 0, 100, 100);
    const pointer = (type: string, clientY: number) => {
      surface.dispatchEvent(
        new window.PointerEvent(type, { bubbles: true, pointerId: 1, clientX: 50, clientY }),
      );
    };
    pointer("pointerdown", 50);
    pointer("pointerup", 50);
    expect(onCommit).not.toHaveBeenCalled();
    pointer("pointerdown", 50);
    pointer("pointermove", 48);
    expect(draft.get()?.annotations).toHaveLength(1);
    pointer("pointerup", 22);
    expect(onCommit).toHaveBeenCalledOnce();
    expect(onCommit.mock.calls[0]?.[0].annotations).toMatchObject([
      {
        kind: tool,
        points: [
          { x: 0.5, y: 0.5 },
          { x: 0.5, y: 0.48 },
          { x: 0.5, y: 0.22 },
        ],
      },
    ]);
  } finally {
    act(() => root.unmount());
    dom.close();
  }
});
