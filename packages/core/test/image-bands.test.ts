import { describe, expect, it } from "vitest";
import {
  affineRectBounds,
  composeAffine,
  computeImageLayout,
  DEFAULT_FRAME_CONFIG,
  exifOrientation,
  invertAffine,
  layerPictureToSource,
  orientationMatrix,
  pixelsDrawnInto,
  planStrips,
  readSizeFor,
  sourceToContentAffine,
  type Affine,
} from "../src/index";

const apply = (m: Affine, x: number, y: number) => ({
  x: m[0] * x + m[2] * y + m[4],
  y: m[1] * x + m[3] * y + m[5],
});

describe("exifOrientation", () => {
  const stored = { width: 800, height: 600 };
  // Where each tag puts the stored top-left and top-right corners, per the EXIF spec's pictures.
  const cases: [number, { x: number; y: number }, { x: number; y: number }][] = [
    [1, { x: 0, y: 0 }, { x: 800, y: 0 }],
    [2, { x: 800, y: 0 }, { x: 0, y: 0 }],
    [3, { x: 800, y: 600 }, { x: 0, y: 600 }],
    [4, { x: 0, y: 600 }, { x: 800, y: 600 }],
    [5, { x: 0, y: 0 }, { x: 0, y: 800 }],
    [6, { x: 600, y: 0 }, { x: 600, y: 800 }],
    [7, { x: 600, y: 800 }, { x: 600, y: 0 }],
    [8, { x: 0, y: 800 }, { x: 0, y: 0 }],
  ];
  it.each(cases)("tag %i places the stored corners", (tag, topLeft, topRight) => {
    const m = orientationMatrix(exifOrientation(tag), stored);
    expect(apply(m, 0, 0)).toEqual(topLeft);
    expect(apply(m, 800, 0)).toEqual(topRight);
  });

  it("treats unknown tags as none", () => {
    expect(exifOrientation(0)).toEqual({ rotation: 0, flipX: false });
    expect(exifOrientation(9)).toEqual({ rotation: 0, flipX: false });
  });
});

describe("affine helpers", () => {
  it("composes inner first and inverts", () => {
    const turn: Affine = [0, 1, -1, 0, 10, 0];
    const shift: Affine = [1, 0, 0, 1, 3, 4];
    const both = composeAffine(shift, turn);
    expect(apply(both, 2, 1)).toEqual({ x: 12, y: 6 });
    const back = apply(invertAffine(both), 12, 6);
    expect(back.x).toBeCloseTo(2);
    expect(back.y).toBeCloseTo(1);
    expect(affineRectBounds(turn, { x: 0, y: 0, width: 4, height: 2 })).toEqual({
      x: 8,
      y: 0,
      width: 2,
      height: 4,
    });
  });
});

describe("sourceToContentAffine", () => {
  it("maps the crop's corners onto the base image", () => {
    const sourceSize = { width: 6000, height: 4000 };
    const geometry = {
      crop: { x: 0.1, y: 0.2, width: 0.5, height: 0.6 },
      rotation: 90,
      flipX: false,
    } as const;
    const layout = computeImageLayout({
      source: sourceSize,
      geometry,
      frame: { ...DEFAULT_FRAME_CONFIG, enabled: true, padding: 40 },
    });
    const m = sourceToContentAffine({ layout, geometry, sourceSize });
    const oriented = orientationMatrix(geometry, sourceSize);
    const back = composeAffine(invertAffine(oriented), [1, 0, 0, 1, 0, 0]);
    const corner = apply(back, layout.cropPixels.x, layout.cropPixels.y);
    const placed = apply(m, corner.x, corner.y);
    expect(placed.x).toBeCloseTo(layout.image.x - layout.content.x);
    expect(placed.y).toBeCloseTo(layout.image.y - layout.content.y);
  });

  it("finds the source pixels a strip reads, rounded out and clipped", () => {
    const sourceSize = { width: 400, height: 300 };
    const geometry = {
      crop: { x: 0, y: 0, width: 1, height: 1 },
      rotation: 90,
      flipX: false,
    } as const;
    const layout = computeImageLayout({
      source: sourceSize,
      geometry,
      frame: DEFAULT_FRAME_CONFIG,
    });
    const toCanvas = sourceToContentAffine({ layout, geometry, sourceSize });
    // Content rows 100..200 of a 300x400 turned image are source columns 100..200.
    expect(
      pixelsDrawnInto({
        toCanvas,
        rect: { x: 0, y: 100, width: 300, height: 100 },
        size: sourceSize,
      }),
    ).toEqual({ x: 99, y: 0, width: 102, height: 300 });
    expect(
      pixelsDrawnInto({
        toCanvas,
        rect: { x: 0, y: 500, width: 300, height: 10 },
        size: sourceSize,
      }),
    ).toBeNull();
  });
});

describe("planStrips", () => {
  it("cuts every maxRows, the last strip holding the rest", () => {
    expect(planStrips({ height: 10, maxRows: 4 })).toEqual([
      { top: 0, bottom: 4 },
      { top: 4, bottom: 8 },
      { top: 8, bottom: 10 },
    ]);
    expect(planStrips({ height: 3, maxRows: 0.5 })).toEqual([
      { top: 0, bottom: 1 },
      { top: 1, bottom: 2 },
      { top: 2, bottom: 3 },
    ]);
  });
});

describe("layerPictureToSource", () => {
  const sourceSize = { width: 4000, height: 3000 };
  const layer = {
    id: "l",
    kind: "image",
    assetId: "a",
    rect: { x: 0.25, y: 0.5, width: 0.5, height: 0.25 },
    naturalWidth: 800,
    naturalHeight: 600,
    radius: 0,
  } as const;

  it("stretches the whole picture over the layer's rect", () => {
    const m = layerPictureToSource({ layer, picture: { width: 800, height: 600 }, sourceSize });
    expect(apply(m, 0, 0)).toEqual({ x: 1000, y: 1500 });
    expect(apply(m, 800, 600)).toEqual({ x: 3000, y: 2250 });
  });

  it("stretches only the crop, measured on the picture as decoded", () => {
    const m = layerPictureToSource({
      layer: { ...layer, crop: { x: 0.5, y: 0, width: 0.5, height: 0.5 } },
      picture: { width: 400, height: 300 },
      sourceSize,
    });
    expect(apply(m, 200, 0)).toEqual({ x: 1000, y: 1500 });
    expect(apply(m, 400, 150)).toEqual({ x: 3000, y: 2250 });
  });
});

describe("readSizeFor", () => {
  const rect = { x: 10, y: 20, width: 1000, height: 600 };

  it("reads a region drawn smaller at the size it is drawn, rounded up", () => {
    expect(readSizeFor({ toCanvas: [0.25, 0, 0, 0.5, 7, 9], rect })).toEqual({
      width: 250,
      height: 300,
    });
  });

  it("measures each axis of a turned image along its own direction", () => {
    expect(readSizeFor({ toCanvas: [0, 0.5, -0.1, 0, 0, 0], rect })).toEqual({
      width: 500,
      height: 60,
    });
  });

  it("never reads more than the region, however much it is enlarged", () => {
    expect(readSizeFor({ toCanvas: [3, 0, 0, 0.001, 0, 0], rect })).toEqual({
      width: 1000,
      height: 1,
    });
  });
});
