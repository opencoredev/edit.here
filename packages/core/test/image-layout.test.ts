import { describe, expect, it } from "vitest";
import {
  addImageRedaction,
  applyRedactionStyle,
  commitImageState,
  computeImageLayout,
  coverPixels,
  createImageHistory,
  createRedaction,
  croppedPixelSize,
  DEFAULT_FRAME_CONFIG,
  enterFrameTool,
  exportFileName,
  FULL_DETAIL_CANVAS_BUDGET,
  FULL_RECT,
  fullDetailCanvasCount,
  fullDetailFits,
  baseImageShift,
  imageLayoutsEqual,
  grownCanvasSize,
  layoutsFitCanvas,
  quarterTurns,
  redactionCellSize,
  redoImageState,
  resolveExportBackground,
  rotationFromQuarterTurns,
  SAFE_CANVAS_EDGE,
  SAFE_CANVAS_PIXELS,
  scaleToFitArea,
  scaleToFitEdge,
  suggestedFrameSize,
  undoImageState,
  type FrameConfig,
  type ImageGeometry,
} from "../src/index";

const SOURCE = { width: 6000, height: 4000 };
const FRAME_ON: FrameConfig = { ...DEFAULT_FRAME_CONFIG, enabled: true, padding: 64, radius: 12 };

describe("computeImageLayout", () => {
  it("is the cropped image alone when the frame is off", () => {
    const layout = computeImageLayout({
      source: SOURCE,
      geometry: { rotation: 0, flipX: false, crop: { x: 0.5, y: 0.5, width: 0.5, height: 0.25 } },
      frame: DEFAULT_FRAME_CONFIG,
    });
    expect(layout.cropPixels).toEqual({ x: 3000, y: 2000, width: 3000, height: 1000 });
    expect(layout.output).toEqual({ width: 3000, height: 1000 });
    expect(layout.image).toEqual({ x: 0, y: 0, width: 3000, height: 1000 });
    expect(layout.radius).toBe(0);
    expect(layout.shadow).toBeNull();
  });

  it("adds padding on every side and swaps edges after a quarter turn", () => {
    const layout = computeImageLayout({
      source: SOURCE,
      geometry: { rotation: 90, flipX: false, crop: FULL_RECT },
      frame: FRAME_ON,
    });
    expect(layout.output).toEqual({ width: 4000 + 128, height: 6000 + 128 });
    expect(layout.image).toEqual({ x: 64, y: 64, width: 4000, height: 6000 });
    expect(layout.shadow).not.toBeNull();
    expect(layout.hairline).toBeGreaterThan(0);
  });

  it("layers a soft ambient shadow over a tight contact shadow", () => {
    const layout = computeImageLayout({
      source: SOURCE,
      geometry: { rotation: 0, flipX: false, crop: FULL_RECT },
      frame: FRAME_ON,
    });
    const shadow = layout.shadow;
    expect(shadow).not.toBeNull();
    if (shadow === null) return;
    expect(shadow.ambient.blur).toBeGreaterThan(shadow.contact.blur);
    expect(shadow.ambient.offsetY).toBeGreaterThan(shadow.contact.offsetY);
  });

  it("scales image, padding and radius together for previews", () => {
    const full = computeImageLayout({
      source: SOURCE,
      geometry: { rotation: 0, flipX: false, crop: FULL_RECT },
      frame: FRAME_ON,
    });
    const preview = computeImageLayout({
      source: SOURCE,
      geometry: { rotation: 0, flipX: false, crop: FULL_RECT },
      frame: FRAME_ON,
      scale: 0.25,
    });
    expect(preview.output.width / full.output.width).toBeCloseTo(0.25, 2);
    expect(preview.image.x).toBe(16);
    expect(preview.radius).toBe(3);
  });

  it("caps the radius at half the short edge", () => {
    const layout = computeImageLayout({
      source: { width: 40, height: 20 },
      geometry: { rotation: 0, flipX: false, crop: FULL_RECT },
      frame: { ...FRAME_ON, radius: 200 },
    });
    expect(layout.radius).toBe(10);
  });

  it("reports the live crop size in pixels", () => {
    expect(
      croppedPixelSize(SOURCE, {
        rotation: 270,
        flipX: true,
        crop: { x: 0, y: 0, width: 0.5, height: 0.5 },
      }),
    ).toEqual({ width: 2000, height: 3000 });
  });
});

/** A framed composition with one layer at `x` (view space) beside the base image. */
function layerAt(x: number) {
  return computeImageLayout({
    source: SOURCE,
    geometry: { crop: FULL_RECT, rotation: 0, flipX: false },
    frame: FRAME_ON,
    bounds: { x: 0, y: 0, width: 2, height: 1 },
    pieces: [
      { rect: FULL_RECT, radius: null },
      { rect: { x, y: 0, width: 0.5, height: 0.5 }, radius: 0 },
    ],
  });
}

describe("imageLayoutsEqual", () => {
  const geometry: ImageGeometry = { crop: FULL_RECT, rotation: 0, flipX: false };
  it("matches layouts computed twice from the same inputs", () => {
    const a = computeImageLayout({ source: SOURCE, geometry, frame: FRAME_ON, scale: 0.5 });
    const b = computeImageLayout({ source: SOURCE, geometry, frame: FRAME_ON, scale: 0.5 });
    expect(a).not.toBe(b);
    expect(imageLayoutsEqual(a, b)).toBe(true);
  });
  it("tells apart layouts that place pixels differently", () => {
    const a = computeImageLayout({ source: SOURCE, geometry, frame: FRAME_ON });
    const padded = computeImageLayout({
      source: SOURCE,
      geometry,
      frame: { ...FRAME_ON, padding: 65 },
    });
    const grown = computeImageLayout({
      source: SOURCE,
      geometry,
      frame: FRAME_ON,
      bounds: { x: 0, y: 0, width: 1.5, height: 1 },
    });
    const unframed = computeImageLayout({ source: SOURCE, geometry, frame: DEFAULT_FRAME_CONFIG });
    expect(imageLayoutsEqual(a, padded)).toBe(false);
    expect(imageLayoutsEqual(a, grown)).toBe(false);
    expect(imageLayoutsEqual(a, unframed)).toBe(false);
  });
  it("compares the shadow shapes of an expanded composition", () => {
    expect(imageLayoutsEqual(layerAt(1.5), layerAt(1.5))).toBe(true);
    expect(imageLayoutsEqual(layerAt(1.5), layerAt(1.25))).toBe(false);
  });
});

describe("baseImageShift", () => {
  const geometry: ImageGeometry = { crop: FULL_RECT, rotation: 0, flipX: false };
  const grownBy = (bounds: { x: number; y: number; width: number; height: number }) =>
    computeImageLayout({
      source: SOURCE,
      geometry,
      frame: DEFAULT_FRAME_CONFIG,
      scale: 0.5,
      bounds,
    });

  it("is the base image's move when only the composition around it changes", () => {
    const base = grownBy({ x: 0, y: 0, width: 1, height: 1 });
    expect(baseImageShift(base, base)).toEqual({ x: 0, y: 0 });
    expect(baseImageShift(base, grownBy({ x: 0, y: 0, width: 1.5, height: 1 }))).toEqual({
      x: 0,
      y: 0,
    });
    expect(baseImageShift(base, grownBy({ x: -0.25, y: -0.5, width: 1.25, height: 1.5 }))).toEqual({
      x: 750,
      y: 1000,
    });
    expect(baseImageShift(grownBy({ x: -0.25, y: 0, width: 1.25, height: 1 }), base)).toEqual({
      x: -750,
      y: 0,
    });
  });

  it("is null when the base image itself is drawn differently", () => {
    const base = grownBy({ x: 0, y: 0, width: 1, height: 1 });
    const cropped = computeImageLayout({
      source: SOURCE,
      geometry: { ...geometry, crop: { x: 0, y: 0, width: 0.5, height: 1 } },
      frame: DEFAULT_FRAME_CONFIG,
      scale: 0.5,
    });
    const smaller = computeImageLayout({
      source: SOURCE,
      geometry,
      frame: DEFAULT_FRAME_CONFIG,
      scale: 0.25,
    });
    expect(baseImageShift(base, cropped)).toBeNull();
    expect(baseImageShift(base, smaller)).toBeNull();
    expect(baseImageShift(base, { ...base, baseRadius: 6 })).toBeNull();
  });
});

describe("layoutsFitCanvas", () => {
  // 5000×3400 cropped to 3000×3000, frame off.
  const source = { width: 5000, height: 3400 };
  const geometry: ImageGeometry = {
    rotation: 0,
    flipX: false,
    crop: { x: 0, y: 0, width: 3000 / 5000, height: 3000 / 3400 },
  };
  const at = (bounds: { x: number; y: number; width: number; height: number }) =>
    computeImageLayout({ source, geometry, frame: DEFAULT_FRAME_CONFIG, bounds });

  it("fits only when every layout the stage sizes a canvas for fits SAFE_CANVAS_PIXELS", () => {
    // Committed: a layer grows the output to 6000×3000, 18M px, past the cap.
    const committed = at({ x: 0, y: 0, width: 2, height: 1 });
    // Live: the layer dragged back over the base image, 3000×3000.
    const live = at({ x: 0, y: 0, width: 1, height: 1 });
    expect(committed.output).toEqual({ width: 6000, height: 3000 });
    expect(live.output).toEqual({ width: 3000, height: 3000 });
    expect(layoutsFitCanvas([live])).toBe(true);
    // The drag still caches canvases in the committed layout, so full detail must stay off.
    expect(layoutsFitCanvas([live, committed])).toBe(false);
    expect(layoutsFitCanvas([committed, live])).toBe(false);
  });

  it("allows exactly SAFE_CANVAS_PIXELS and nothing past it", () => {
    const edge = Math.sqrt(SAFE_CANVAS_PIXELS);
    expect(layoutsFitCanvas([{ output: { width: edge, height: edge } }])).toBe(true);
    expect(layoutsFitCanvas([{ output: { width: edge + 1, height: edge } }])).toBe(false);
  });

  it("refuses an edge past SAFE_CANVAS_EDGE even when the area fits", () => {
    // Three 16,200×200 layers side by side past a strip, frame off: 13.3M px, under the area cap,
    // but Chromium refuses an edge over 65,535 px and Firefox one over 32,767 px.
    const strip = { width: 66_744, height: 200 };
    expect(strip.width * strip.height).toBeLessThanOrEqual(SAFE_CANVAS_PIXELS);
    expect(layoutsFitCanvas([{ output: strip }])).toBe(false);
    expect(layoutsFitCanvas([{ output: { width: 200, height: 66_744 } }])).toBe(false);
  });

  it("allows exactly SAFE_CANVAS_EDGE on either edge and nothing past it", () => {
    expect(layoutsFitCanvas([{ output: { width: SAFE_CANVAS_EDGE, height: 1024 } }])).toBe(true);
    expect(layoutsFitCanvas([{ output: { width: 1024, height: SAFE_CANVAS_EDGE } }])).toBe(true);
    expect(layoutsFitCanvas([{ output: { width: SAFE_CANVAS_EDGE + 1, height: 1 } }])).toBe(false);
    expect(layoutsFitCanvas([{ output: { width: 1, height: SAFE_CANVAS_EDGE + 1 } }])).toBe(false);
  });
});

describe("grownCanvasSize", () => {
  it("grows to hold both the retained and the needed size", () => {
    expect(grownCanvasSize(null, { width: 300, height: 200 })).toEqual({ width: 300, height: 200 });
    expect(grownCanvasSize({ width: 400, height: 100 }, { width: 300, height: 200 })).toEqual({
      width: 400,
      height: 200,
    });
  });

  it("drops the retained size when keeping it would pass SAFE_CANVAS_PIXELS", () => {
    // A layer on a 3200×3200 image dragged 1000 px right, then 1000 px down in one gesture: each
    // composition fits, but the larger of each edge would be 4200×4200, 17.64M px.
    const wide = { width: 4200, height: 3200 };
    const tall = { width: 3200, height: 4200 };
    expect(layoutsFitCanvas([{ output: wide }, { output: tall }])).toBe(true);
    expect(grownCanvasSize(wide, tall)).toEqual(tall);
  });

  it("drops the retained size when keeping it would pass SAFE_CANVAS_EDGE", () => {
    // The work canvas last held a strip wider than SAFE_CANVAS_EDGE; the next composition is
    // small, and holding on to the strip's width would keep an edge no browser can rely on.
    const strip = { width: 20_000, height: 100 };
    const small = { width: 200, height: 200 };
    expect(20_000 * 200).toBeLessThanOrEqual(SAFE_CANVAS_PIXELS);
    expect(grownCanvasSize(strip, small)).toEqual(small);
  });

  it("drops the retained size when keeping it would pass the pixels it may hold", () => {
    // At 1:1 the work canvas is budgeted at the largest layout, 6000×1000. A drag through a
    // 6000×1000 and then a 3000×2000 composition would grow it to 6000×2000, twice that.
    const wide = { width: 6000, height: 1000 };
    const tall = { width: 3000, height: 2000 };
    expect(grownCanvasSize(wide, tall, 6000 * 1000)).toEqual(tall);
    expect(grownCanvasSize({ width: 3000, height: 1000 }, wide, 6000 * 1000)).toEqual(wide);
    expect(grownCanvasSize(wide, tall)).toEqual({ width: 6000, height: 2000 });
  });
});

const NOTHING = { frame: false, edge: false, redactions: false, annotations: false };
const EVERYTHING = { frame: true, edge: true, redactions: true, annotations: true };
const output = (width: number, height: number) => ({ output: { width, height } });

describe("fullDetailFits", () => {
  it("counts the full-resolution canvases each part of the document adds", () => {
    // The display canvas and the redaction cache's unredacted base.
    expect(fullDetailCanvasCount(NOTHING)).toBe(2);
    expect(fullDetailCanvasCount({ ...NOTHING, frame: true })).toBe(3);
    expect(fullDetailCanvasCount({ ...NOTHING, edge: true })).toBe(3);
    expect(fullDetailCanvasCount({ ...NOTHING, redactions: true })).toBe(5);
    expect(fullDetailCanvasCount({ ...NOTHING, annotations: true })).toBe(5);
    expect(fullDetailCanvasCount(EVERYTHING)).toBe(10);
  });

  it("refuses a 4000×4000 framed image with drawings and redactions", () => {
    // Ten canvases of 16M px each would be about 610 MiB.
    expect(fullDetailFits({ layouts: [output(4000, 4000)], contents: EVERYTHING })).toBe(false);
    expect(fullDetailFits({ layouts: [output(4000, 4000)], contents: NOTHING })).toBe(true);
    expect(
      fullDetailFits({ layouts: [output(4000, 4000)], contents: { ...NOTHING, frame: true } }),
    ).toBe(false);
  });

  it("allows exactly the budget and nothing past it", () => {
    // Ten canvases of 4 bytes a pixel: the budget allows 3,355,443 px each.
    expect(Math.floor(FULL_DETAIL_CANVAS_BUDGET / 4 / 10)).toBe(3_355_443);
    expect(1832 * 1831).toBeLessThanOrEqual(3_355_443);
    expect(1832 * 1832).toBeGreaterThan(3_355_443);
    expect(fullDetailFits({ layouts: [output(1832, 1831)], contents: EVERYTHING })).toBe(true);
    expect(fullDetailFits({ layouts: [output(1832, 1832)], contents: EVERYTHING })).toBe(false);
  });

  it("keeps a 1080p screenshot exact with everything on, and a framed 4K one off", () => {
    // 1920×1080 framed with 64 px padding: 2048×1208, about 94 MiB across ten canvases.
    expect(fullDetailFits({ layouts: [output(2048, 1208)], contents: EVERYTHING })).toBe(true);
    // 3840×2160 framed: about 139 MiB in four canvases (display, base, frame, edge).
    expect(
      fullDetailFits({
        layouts: [output(3968, 2288)],
        contents: { ...NOTHING, frame: true, edge: true },
      }),
    ).toBe(false);
  });

  it("budgets for the largest layout the render sizes canvases from", () => {
    // During a drag the stage caches in the committed layout, here the larger one.
    const live = output(1500, 1500);
    const committed = output(2500, 1500);
    expect(fullDetailFits({ layouts: [live], contents: EVERYTHING })).toBe(true);
    expect(fullDetailFits({ layouts: [live, committed], contents: EVERYTHING })).toBe(false);
    expect(fullDetailFits({ layouts: [committed, live], contents: EVERYTHING })).toBe(false);
  });

  it("still refuses an edge past SAFE_CANVAS_EDGE well under the budget", () => {
    expect(fullDetailFits({ layouts: [output(20_000, 100)], contents: NOTHING })).toBe(false);
    expect(fullDetailFits({ layouts: [output(SAFE_CANVAS_EDGE, 100)], contents: NOTHING })).toBe(
      true,
    );
  });

  it("is never looser than SAFE_CANVAS_PIXELS", () => {
    const edge = Math.sqrt(SAFE_CANVAS_PIXELS);
    expect(fullDetailFits({ layouts: [output(edge, edge)], contents: NOTHING })).toBe(true);
    expect(fullDetailFits({ layouts: [output(edge + 1, edge)], contents: NOTHING })).toBe(false);
  });
});

describe("scaling helpers", () => {
  it("fits edges and canvas areas", () => {
    expect(scaleToFitEdge(SOURCE, 2048)).toBeCloseTo(2048 / 6000);
    expect(scaleToFitEdge({ width: 800, height: 600 }, 2048)).toBe(1);
    const s = scaleToFitArea({ width: 8000, height: 8000 }, 16_000_000);
    expect(8000 * s * 8000 * s).toBeCloseTo(16_000_000, -2);
  });

  it("suggests a frame proportional to the image", () => {
    expect(suggestedFrameSize({ width: 2880, height: 1800 })).toEqual({ padding: 173, radius: 43 });
    expect(suggestedFrameSize({ width: 200, height: 100 }).padding).toBe(24);
  });
});

describe("resolveExportBackground", () => {
  it("paints the frame background unless transparent", () => {
    expect(
      resolveExportBackground({ frame: FRAME_ON, transparent: false, format: "image/png" }).kind,
    ).toBe("frame");
    expect(
      resolveExportBackground({ frame: FRAME_ON, transparent: true, format: "image/png" }).kind,
    ).toBe("transparent");
    expect(
      resolveExportBackground({ frame: FRAME_ON, transparent: true, format: "image/webp" }).kind,
    ).toBe("transparent");
  });

  it("never leaves JPEG transparent", () => {
    expect(
      resolveExportBackground({ frame: FRAME_ON, transparent: true, format: "image/jpeg" }).kind,
    ).toBe("frame");
    expect(
      resolveExportBackground({
        frame: DEFAULT_FRAME_CONFIG,
        transparent: true,
        format: "image/jpeg",
      }).kind,
    ).toBe("matte");
    expect(
      resolveExportBackground({
        frame: { ...FRAME_ON, preset: "none" },
        transparent: false,
        format: "image/jpeg",
      }).kind,
    ).toBe("matte");
  });

  it("names the exported file", () => {
    expect(exportFileName("shot.final.png", "image/jpeg")).toBe("shot.final-edited.jpg");
    expect(exportFileName(".png", "image/webp")).toBe("image-edited.webp");
    expect(exportFileName("photo", "image/png")).toBe("photo-edited.png");
  });
});

describe("redaction pixels", () => {
  it("sizes cells by the long edge so preview and export match", () => {
    const full = redactionCellSize({ intensity: 0.6, imageLongEdge: 6000 });
    const preview = redactionCellSize({ intensity: 0.6, imageLongEdge: 2000 });
    expect(full / preview).toBeCloseTo(3, 0);
    expect(redactionCellSize({ intensity: 0, imageLongEdge: 10 })).toBe(2);
  });

  it("covers every touched pixel", () => {
    expect(
      coverPixels({ x: 0.101, y: 0.2, width: 0.2, height: 0.0999 }, { width: 100, height: 10 }),
    ).toEqual({ x: 10, y: 2, width: 21, height: 1 });
  });
});

describe("image history", () => {
  const redaction = createRedaction({
    id: "r1",
    rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
    style: "blackout",
  });

  it("sizes the default frame to the image", () => {
    const { frame } = createImageHistory(SOURCE).present;
    expect(frame.padding).toBe(360);
    expect(frame.radius).toBe(90);
    expect(frame.preset).toBe("dusk");
  });

  it("records document changes and ignores view changes", () => {
    const h0 = createImageHistory(SOURCE);
    const h1 = commitImageState(h0, { ...h0.present, tool: "redact" });
    expect(h1.past).toHaveLength(0);
    const h2 = commitImageState(h1, addImageRedaction(h1.present, redaction));
    expect(h2.past).toHaveLength(1);
    expect(h2.present.selectedRedactionId).toBe("r1");
  });

  it("keeps the tool on undo and drops a selection that no longer exists", () => {
    let h = createImageHistory(SOURCE);
    h = commitImageState(h, addImageRedaction({ ...h.present, tool: "redact" }, redaction));
    h = commitImageState(h, enterFrameTool(h.present, true));
    expect(h.present.frame.enabled).toBe(true);
    h = undoImageState(h);
    expect(h.present.tool).toBe("frame");
    expect(h.present.frame.enabled).toBe(false);
    h = undoImageState(h);
    expect(h.present.redactions).toHaveLength(0);
    expect(h.present.selectedRedactionId).toBeNull();
    h = redoImageState(redoImageState(h));
    expect(h.present.frame.enabled).toBe(true);
    expect(undoImageState(createImageHistory(SOURCE)).past).toHaveLength(0);
  });

  it("restyles the selected redaction", () => {
    const state = addImageRedaction(createImageHistory(SOURCE).present, redaction);
    const next = applyRedactionStyle(state, "pixelate");
    expect(next.redactionStyle).toBe("pixelate");
    expect(next.redactions[0]?.style).toBe("pixelate");
    const none = applyRedactionStyle({ ...state, selectedRedactionId: null }, "blur");
    expect(none.redactions[0]?.style).toBe("blackout");
  });

  it("does not re-enable a frame the user turned off", () => {
    const state = createImageHistory(SOURCE).present;
    expect(enterFrameTool(state, false).frame.enabled).toBe(false);
  });

  it("converts quarter turns", () => {
    expect(quarterTurns(270)).toBe(3);
    expect(rotationFromQuarterTurns(-1)).toBe(270);
    expect(rotationFromQuarterTurns(5)).toBe(90);
  });
});
