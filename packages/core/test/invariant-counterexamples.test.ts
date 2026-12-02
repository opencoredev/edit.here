import { describe, expect, it } from "vitest";
import {
  applyAnnotationStyle,
  commitImageState,
  createHistory,
  createInitialImageState,
  createInitialVideoSegments,
  createInitialVideoState,
  createRedaction,
  computeImageLayout,
  DEFAULT_FRAME_CONFIG,
  detectMediaKindSync,
  dragRect,
  FILE_INPUT_ACCEPT,
  filmstripTimestamps,
  firstKeptTime,
  imageCropPixels,
  FULL_RECT,
  lastKeptTime,
  minViewRectSize,
  MIN_SEGMENT_DURATION,
  moveAnnotation,
  nudgeCrop,
  nudgeLayerCrop,
  parseVideoDocumentState,
  replaceImageAnnotation,
  resizeCrop,
  sameAnnotationControls,
  SAFE_CANVAS_PIXELS,
  scaleLayoutToFitArea,
  setVideoInPoint,
  setVideoOutPoint,
  sourceRectToView,
  splitVideoAtTime,
  updateRedaction,
  viewRectToSource,
  type FileLike,
  type ImageDocumentState,
  type ImageGeometry,
} from "../src/index";

// Counterexamples the core invariants climb found (CEX ids from its INVARIANTS.md). Each was an
// `it.fails` repro there; here each pins the fixed behavior.

/** HTML `accept` matching: a `.ext` token matches the name's suffix, `type/*` the MIME's top type. */
function acceptAdmits(accept: string, file: FileLike): boolean {
  const name = file.name.toLowerCase();
  const mime = file.type.toLowerCase();
  return accept.split(",").some((token) => {
    if (token.startsWith(".")) return name.endsWith(token.toLowerCase());
    if (token.endsWith("/*")) return mime.startsWith(token.slice(0, -1));
    return mime === token;
  });
}

describe("invariant counterexamples", () => {
  // [0,5] + [5,10]; an in point one frame (30 fps) before the split used to be ignored, so
  // nothing was cut. Mirror: an out point one frame after the split kept all of [5,10]. Both now
  // back off to 50 ms from the split, so they keep every frame asked for and cut the rest.
  it("CEX-TL-01: setVideoInPoint/setVideoOutPoint keep no media more than MIN_SEGMENT_DURATION beyond the point", () => {
    const segments = splitVideoAtTime({
      segments: createInitialVideoSegments({ duration: 10 }),
      time: 5,
      newId: "b",
    });
    const inTime = 149 / 30;
    const outTime = 151 / 30;
    const afterIn = setVideoInPoint({ segments, time: inTime, newId: "x" });
    const afterOut = setVideoOutPoint({ segments, time: outTime, newId: "y" });
    expect({
      firstKept: firstKeptTime(afterIn) ?? 0,
      lastKept: lastKeptTime(afterOut) ?? 0,
    }).toEqual({
      firstKept: expect.toSatisfy((t: number) => t >= inTime - MIN_SEGMENT_DURATION),
      lastKept: expect.toSatisfy((t: number) => t <= outTime + MIN_SEGMENT_DURATION),
    });
    expect(firstKeptTime(afterIn)).toBeLessThanOrEqual(inTime);
    expect(lastKeptTime(afterOut)).toBeGreaterThanOrEqual(outTime);
  });

  it("CEX-TL-01: a segment too short to split 50 ms from its edge stays whole and restores nothing", () => {
    const segments = [
      { id: "a", start: 0, end: 4.98, deleted: true },
      { id: "b", start: 4.98, end: 5, deleted: false },
      { id: "c", start: 5, end: 10, deleted: false },
    ];
    expect(setVideoInPoint({ segments, time: 599 / 120, newId: "x" })).toEqual(segments);
    const short = [
      { id: "a", start: 0, end: 295 / 60, deleted: false },
      { id: "b", start: 295 / 60, end: 5, deleted: false },
      { id: "c", start: 5, end: 10, deleted: false },
    ];
    expect(
      setVideoInPoint({ segments: short, time: 299 / 60, newId: "x" }).map((s) => s.deleted),
    ).toEqual([true, false, false]);
    const tail = [
      { id: "a", start: 0, end: 5, deleted: false },
      { id: "b", start: 5, end: 5.02, deleted: false },
      { id: "c", start: 5.02, end: 10, deleted: true },
    ];
    expect(setVideoOutPoint({ segments: tail, time: 5.01, newId: "y" })).toEqual(tail);
  });

  // 4098x4095 is just over SAFE_CANVAS_PIXELS. The exact area scale (0.99988) rounds back up to
  // 4098x4095, so the export's iOS retry asked for the same oversized canvas. The retry now uses
  // scaleLayoutToFitArea, which checks the rounded layout.
  it("CEX-LAYOUT-01: the layout at the export's fallback scale fits under the canvas area limit", () => {
    const source = { width: 4098, height: 4095 };
    const geometry: ImageGeometry = { crop: FULL_RECT, rotation: 0, flipX: false };
    const layoutAt = (scale: number) =>
      computeImageLayout({ source, geometry, frame: DEFAULT_FRAME_CONFIG, scale });
    const scale = scaleLayoutToFitArea({ layoutAt, maxPixels: SAFE_CANVAS_PIXELS });
    const { output } = layoutAt(scale);
    expect(output.width * output.height).toBeLessThanOrEqual(SAFE_CANVAS_PIXELS);
    expect(output.width).toBeGreaterThanOrEqual(4096);
  });

  // Framed 3900x4138 with 40 px padding: the exact area scale rounds to 3979x4217, over the limit.
  it("CEX-LAYOUT-01: the fallback scale also fits a framed layout, whose padding rounds too", () => {
    const source = { width: 3900, height: 4138 };
    const geometry: ImageGeometry = { crop: FULL_RECT, rotation: 0, flipX: false };
    const frame = { ...DEFAULT_FRAME_CONFIG, enabled: true, padding: 40 };
    const layoutAt = (scale: number) => computeImageLayout({ source, geometry, frame, scale });
    const { output } = layoutAt(scaleLayoutToFitArea({ layoutAt, maxPixels: SAFE_CANVAS_PIXELS }));
    expect(output.width * output.height).toBeLessThanOrEqual(SAFE_CANVAS_PIXELS);
  });

  // Redaction box (source x 0.1..0.9) wider than a crop of x 0.3..0.7, so its view rect is
  // { x: -0.5, width: 2 }. A pure vertical move used to pin its view x to 1 - 2 = -1, so the
  // stored source rect jumped from x 0.1 to x 0.
  it("CEX-GEO-01: a vertical drag of a redaction never shifts it horizontally in the source", () => {
    const geometry: ImageGeometry = {
      crop: { x: 0.3, y: 0, width: 0.4, height: 1 },
      rotation: 0,
      flipX: false,
    };
    const source = { x: 0.1, y: 0.4, width: 0.8, height: 0.1 };
    const view = dragRect({
      rect: sourceRectToView(source, geometry),
      handle: "move",
      dx: 0,
      dy: 0.1,
    });
    const [moved] = updateRedaction(
      [createRedaction({ id: "r", rect: source, style: "blackout" })],
      "r",
      { rect: viewRectToSource(view, geometry) },
    );
    expect(moved?.rect.x).toBeCloseTo(source.x, 9);
    expect(moved?.rect.y).toBeCloseTo(0.5, 9);
  });

  // Crop 0.45..0.55, redaction source x 0.46..0.51. Dragging its west handle by dx 0.45 used to
  // stop at a view-space minimum smaller than the source one, then createRedaction grew the box
  // east: 0.51 -> 0.515. The overlay now passes minViewRectSize, as here.
  it("CEX-GEO-02: dragging a redaction's west handle never moves its east edge", () => {
    const geometry: ImageGeometry = {
      crop: { x: 0.45, y: 0.45, width: 0.1, height: 0.1 },
      rotation: 0,
      flipX: false,
    };
    const source = { x: 0.46, y: 0.46, width: 0.05, height: 0.05 };
    const view = dragRect({
      rect: sourceRectToView(source, geometry),
      handle: "w",
      dx: 0.45,
      dy: 0,
      minSize: minViewRectSize(geometry),
    });
    const [resized] = updateRedaction(
      [createRedaction({ id: "r", rect: source, style: "blackout" })],
      "r",
      { rect: viewRectToSource(view, geometry) },
    );
    expect((resized?.rect.x ?? 0) + (resized?.rect.width ?? 0)).toBeCloseTo(
      source.x + source.width,
      9,
    );
  });

  // Segments a [0, 0.0005] then b [-0.0004, 10]: each boundary sits within the parser's 1 ms
  // tolerance, so it accepted b starting before a. A save like that now starts fresh.
  it("CEX-PERSIST-01: parsed video segments are in timeline order", () => {
    const stored = {
      ...createInitialVideoState(10),
      segments: [
        { id: "a", start: 0, end: 0.0005, deleted: false },
        { id: "b", start: -0.0004, end: 10, deleted: false },
      ],
    };
    const starts = parseVideoDocumentState(stored, 10)?.segments.map((s) => s.start) ?? [];
    expect(starts.every((start, i) => i === 0 || start > (starts[i - 1] ?? -Infinity))).toBe(true);
    expect(parseVideoDocumentState(stored, 10)).toBeNull();
    const backtracking = {
      ...createInitialVideoState(10),
      segments: [
        { id: "a", start: 0, end: 1, deleted: false },
        { id: "b", start: 0.9991, end: 0.9992, deleted: false },
        { id: "c", start: 0.9992, end: 10, deleted: false },
      ],
    };
    expect(parseVideoDocumentState(backtracking, 10)).toBeNull();
  });

  it("CEX-FD-01: a file whose MIME type is image/svg+xml never opens, whatever its name", () => {
    expect(detectMediaKindSync({ name: "logo.png", type: "image/svg+xml", size: 1 })).toBeNull();
    expect(
      detectMediaKindSync({ name: "logo.png", type: "Image/SVG+XML; charset=utf-8", size: 1 }),
    ).toBeNull();
  });

  // `image/*` in the accept list let the picker offer SVGs, which detection then rejects.
  it("CEX-FD-02: every file the picker's accept list admits is one detection opens", () => {
    const svg = { name: "logo.svg", type: "image/svg+xml", size: 1 };
    const heic = { name: "IMG_4581.HEIC", type: "image/heic", size: 1 };
    expect(acceptAdmits(FILE_INPUT_ACCEPT, heic)).toBe(true);
    expect(detectMediaKindSync(heic)).toBe("image");
    expect(!acceptAdmits(FILE_INPUT_ACCEPT, svg) || detectMediaKindSync(svg) !== null).toBe(true);
    for (const token of FILE_INPUT_ACCEPT.split(",").filter((t) => !t.startsWith("."))) {
      const type = token.endsWith("/*") ? `${token.slice(0, -1)}x-any` : token;
      expect({ token, kind: detectMediaKindSync({ name: "file", type, size: 1 }) }).toEqual({
        token,
        kind: expect.toSatisfy((kind: unknown) => kind !== null),
      });
    }
  });
});

describe("invariant counterexamples, second climb", () => {
  // One tile of a 0.5 ms clip used to ask the decoder for -0.5 ms (duration minus the 1 ms
  // margin, taken after the clamp to 0).
  it("CEX-PLAY-01: filmstripTimestamps stays inside [0, duration) for a clip under 1 ms", () => {
    expect(filmstripTimestamps({ duration: 0.0005, count: 1 })).toEqual([0]);
    expect(filmstripTimestamps({ duration: 0.0005, count: 3 })).toEqual([0, 0, 0]);
  });

  // A 19.2 px crop on the left edge of a 1920x1080 frame, under the 43.2 px drag minimum: a west
  // handle clamped its left edge into [0, right - min] = [0, -24] and left the frame.
  it("CEX-VCROP-01: resizeCrop keeps a crop under the drag minimum inside the frame", () => {
    const rect = { x: 0, y: 0, width: 0.01, height: 0.01 };
    const frame = { width: 1920, height: 1080 };
    for (const handle of ["w", "n", "nw", "sw"] as const) {
      const r = resizeCrop({ rect, handle, dx: 0, dy: 0, aspect: "free", frame });
      expect({ handle, x: r.x, y: r.y }).toEqual({ handle, x: 0, y: 0 });
      expect(r.x + r.width).toBeLessThanOrEqual(1);
      expect(r.y + r.height).toBeLessThanOrEqual(1);
    }
  });

  // A crop centered on a 7 px image starts at 1.5 px, which rounds to 2. One arrow press added
  // 1 / 7, and (1.5 / 7 + 1 / 7) * 7 is 2.4999999999999996, so the exported crop stayed at 2.
  it("CEX-GEO-03: each 1 px nudgeCrop moves the crop's pixel rect by exactly 1 px", () => {
    const oriented = { width: 7, height: 7 };
    let crop = { x: 1.5 / 7, y: 1.5 / 7, width: 3 / 7, height: 3 / 7 };
    const xs = [imageCropPixels(crop, oriented).x];
    for (let press = 0; press < 2; press++) {
      crop = nudgeCrop({ crop, oriented, dxPixels: 1, dyPixels: 0 });
      xs.push(imageCropPixels(crop, oriented).x);
    }
    expect(xs).toEqual([2, 3, 4]);
    const down = nudgeCrop({ crop, oriented, dxPixels: 0, dyPixels: 1 });
    expect(imageCropPixels(down, oriented)).toEqual({ ...imageCropPixels(crop, oriented), y: 3 });
  });

  // x 49.5 px and width 50.5 px export as 50..100, clipped by the right edge; Left must move that
  // 50 px span to 49..99, not grow it to 51 px.
  it("CEX-GEO-03: a nudge moves the exported pixel span without resizing it", () => {
    const oriented = { width: 100, height: 100 };
    const crop = { x: 0.495, y: 0, width: 0.505, height: 1 };
    expect(imageCropPixels(crop, oriented)).toEqual({ x: 50, y: 0, width: 50, height: 100 });
    const left = nudgeCrop({ crop, oriented, dxPixels: -1, dyPixels: 0 });
    expect(imageCropPixels(left, oriented)).toEqual({ x: 49, y: 0, width: 50, height: 100 });
    expect(nudgeCrop({ crop, oriented, dxPixels: 1, dyPixels: 0 })).toBe(crop);
  });

  // A picture layer's crop is sampled at fractional source pixels, so its nudge stays a plain
  // one-pixel translation: Right then Left comes back to where it started.
  it("CEX-GEO-03: a picture layer crop nudges by exactly one source pixel, fractions kept", () => {
    const oriented = { width: 100, height: 100 };
    const crop = { x: 0.015, y: 0.2, width: 0.3, height: 0.5 };
    const right = nudgeLayerCrop({ crop, oriented, dxPixels: 1, dyPixels: 0 });
    expect(right.x * 100).toBeCloseTo(2.5, 9);
    expect(right.width).toBe(crop.width);
    const back = nudgeLayerCrop({ crop: right, oriented, dxPixels: -1, dyPixels: 0 });
    expect(back.x).toBeCloseTo(crop.x, 12);
    expect(back.y).toBe(crop.y);
  });

  // With a red pen selected, clicking the red swatch (or leaving the custom color input without
  // picking) rebuilt the annotation list, so it made an undo step that changed nothing.
  it("CEX-ANN-02: restyling a selected drawing with its own style makes no undo step", () => {
    const state: ImageDocumentState = {
      ...createInitialImageState(),
      tool: "select",
      annotations: [
        { id: "a0", kind: "pen", color: "#ff3b30", size: 0.005, points: [{ x: 0, y: 0 }] },
      ],
      selectedAnnotationId: "a0",
    };
    for (const patch of [
      {},
      { color: "#ff3b30" },
      { size: 0.005 },
      { color: "#ff3b30", size: 0.005 },
    ]) {
      const next = applyAnnotationStyle(state, patch);
      expect(next.annotations).toBe(state.annotations);
      expect(commitImageState(createHistory(state), next).past).toHaveLength(0);
    }
    const recolored = applyAnnotationStyle(state, { color: "#000000" });
    expect(recolored.annotations[0]).toMatchObject({ color: "#000000", size: 0.005 });
    expect(commitImageState(createHistory(state), recolored).past).toHaveLength(1);
  });

  // Moving a picture went to view space and back, so under a 1% crop its height came back an ulp
  // off: the size the controls compare changed, and they re-rendered on every pointer move.
  it("CEX-REPAINT-01: moving the selected picture keeps its size and its tool controls", () => {
    const picture = {
      id: "a0",
      kind: "image" as const,
      assetId: "asset",
      rect: { x: 0, y: 0, width: 0.02, height: 0.3469202819720177 },
      naturalWidth: 1,
      naturalHeight: 1,
      radius: 0,
    };
    const state: ImageDocumentState = {
      ...createInitialImageState(),
      crop: { x: 0, y: 0, width: 0.01, height: 0.01 },
      annotations: [picture],
      selectedAnnotationId: "a0",
    };
    for (const [dx, dy] of [
      [0, 0],
      [0.25, -0.5],
    ] as const) {
      const moved = moveAnnotation({ annotation: picture, dx, dy, geometry: state });
      expect(moved.rect.width).toBe(picture.rect.width);
      expect(moved.rect.height).toBe(picture.rect.height);
      expect(sameAnnotationControls(state, replaceImageAnnotation(state, moved))).toBe(true);
    }
  });
});
