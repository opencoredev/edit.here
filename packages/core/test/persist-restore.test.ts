import { describe, expect, it } from "vitest";
import {
  createImageDocument,
  createInitialVideoState,
  restoreImageDocumentState,
  restoreVideoDocumentState,
  splitVideoAtTime,
  type ImageDocumentState,
  type VideoDocumentState,
} from "../src/index";

// A project saved by an earlier build, a newer one, or a cut-short write reopens with every edit
// that still reads, and says how many it left out.

const fresh = (): ImageDocumentState => createImageDocument({ width: 400, height: 300 });

function edited(): ImageDocumentState {
  return {
    ...fresh(),
    rotation: 90,
    flipX: true,
    redactions: [
      { id: "r1", rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }, style: "blur", intensity: 8 },
    ],
    annotations: [
      { id: "p1", kind: "pen", color: "#f00", size: 0.01, points: [{ x: 0.1, y: 0.2 }] },
      {
        id: "b1",
        kind: "rectangle",
        color: "#0f0",
        size: 0.01,
        rect: { x: 0.5, y: 0.5, width: 0.2, height: 0.2 },
      },
      {
        id: "l1",
        kind: "image",
        assetId: "asset",
        rect: { x: 0.2, y: 0.2, width: 0.3, height: 0.3 },
        naturalWidth: 96,
        naturalHeight: 64,
        radius: 0,
      },
    ],
    selectedAnnotationId: "b1",
  };
}

const stored = (value: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(value));
const ASSETS = new Set(["asset"]);

describe("restoreImageDocumentState", () => {
  it("hands back a readable document as it was", () => {
    const state = edited();
    expect(restoreImageDocumentState(stored(state), ASSETS, fresh())).toEqual({
      state,
      lost: 0,
      lostRedactions: 0,
    });
  });

  it("skips a tool, an annotation kind and fields a newer build added, without a loss", () => {
    const input = stored(edited());
    input["tool"] = "magic-wand";
    input["schemaVersion"] = 9;
    input["annotations"] = [
      ...(input["annotations"] as unknown[]),
      { id: "s1", kind: "sticker", emoji: "x", at: { x: 0.5, y: 0.5 }, color: "#fff", size: 4 },
    ];
    const restored = restoreImageDocumentState(input, ASSETS, fresh());
    expect(restored?.lost).toBe(0);
    expect(restored?.state).toEqual({ ...edited(), tool: "select", selectedAnnotationId: null });
  });

  it("keeps the rest when one annotation is broken, and counts it", () => {
    const input = stored(edited());
    const annotations = input["annotations"] as Record<string, unknown>[];
    annotations[1] = { ...annotations[1], rect: { x: 0.1, y: 0.1, width: "wide", height: 0.2 } };
    const restored = restoreImageDocumentState(input, ASSETS, fresh());
    expect(restored?.lost).toBe(1);
    expect(restored?.state.annotations.map((a) => a.id)).toEqual(["p1", "l1"]);
    expect(restored?.state.rotation).toBe(90);
    expect(restored?.state.redactions).toHaveLength(1);
  });

  it("falls back field by field and counts each", () => {
    const input = stored(edited());
    input["rotation"] = 45;
    input["frame"] = "gold";
    const restored = restoreImageDocumentState(input, ASSETS, fresh());
    expect(restored?.lost).toBe(2);
    expect(restored?.state.rotation).toBe(0);
    expect(restored?.state.frame).toEqual(fresh().frame);
    expect(restored?.state.flipX).toBe(true);
  });

  it("counts an annotation whose kind is missing or not a name", () => {
    const input = stored(edited());
    const annotations = input["annotations"] as Record<string, unknown>[];
    const { kind: _pen, ...noKind } = annotations[0] ?? {};
    annotations[0] = noKind;
    annotations[1] = { ...annotations[1], kind: 7 };
    const restored = restoreImageDocumentState(input, ASSETS, fresh());
    expect(restored?.lost).toBe(2);
    expect(restored?.state.annotations.map((a) => a.id)).toEqual(["l1"]);
  });

  it("names the redactions it couldn't restore apart from other lost edits", () => {
    const input = stored(edited());
    const redactions = input["redactions"] as Record<string, unknown>[];
    input["redactions"] = [
      ...redactions,
      {
        id: "r2",
        rect: { x: 0.5, y: 0.5, width: 0.1, height: 0.1 },
        style: "smudge",
        intensity: 8,
      },
      { id: "r3", rect: null, style: "blackout", intensity: 1 },
    ];
    const annotations = input["annotations"] as Record<string, unknown>[];
    annotations[0] = { ...annotations[0], points: "scribble" };
    const restored = restoreImageDocumentState(input, ASSETS, fresh());
    expect(restored?.lost).toBe(3);
    expect(restored?.lostRedactions).toBe(2);
    expect(restored?.state.redactions.map((r) => r.id)).toEqual(["r1"]);
  });

  it("marks redactions lost without a count when the list doesn't read", () => {
    const input = stored(edited());
    input["redactions"] = "r1";
    const restored = restoreImageDocumentState(input, ASSETS, fresh());
    expect(restored?.lost).toBe(1);
    expect(restored?.lostRedactions).toBe("unknown");
    expect(restored?.state.redactions).toEqual([]);
  });

  it("counts no lost redaction when only other edits are lost", () => {
    const input = stored(edited());
    input["rotation"] = 45;
    const restored = restoreImageDocumentState(input, new Set(), fresh());
    expect(restored?.lost).toBe(2);
    expect(restored?.lostRedactions).toBe(0);
  });

  it("counts a picture layer whose file was not stored", () => {
    const restored = restoreImageDocumentState(stored(edited()), new Set(), fresh());
    expect(restored?.lost).toBe(1);
    expect(restored?.state.annotations.map((a) => a.id)).toEqual(["p1", "b1"]);
  });

  it("gives up only on a value that is not a document", () => {
    expect(restoreImageDocumentState('{"tool":"pen","crop":{"x":0,', ASSETS, fresh())).toBeNull();
    expect(restoreImageDocumentState(null, ASSETS, fresh())).toBeNull();
    expect(restoreImageDocumentState([], ASSETS, fresh())).toBeNull();
  });
});

const freshVideo = (): VideoDocumentState => createInitialVideoState(2);

function editedVideo(): VideoDocumentState {
  return {
    ...freshVideo(),
    segments: splitVideoAtTime({ segments: freshVideo().segments, time: 1, newId: "s2" }),
    rotation: 90,
    muted: true,
  };
}

describe("restoreVideoDocumentState", () => {
  it("hands back a readable document as it was", () => {
    const state = editedVideo();
    expect(restoreVideoDocumentState(stored(state), freshVideo())).toEqual({
      state,
      lost: 0,
      lostRedactions: 0,
    });
  });

  it("skips a tool and fields a newer build added, without a loss", () => {
    const input = stored(editedVideo());
    input["tool"] = "color";
    input["grade"] = { lift: 0.1 };
    expect(restoreVideoDocumentState(input, freshVideo())).toEqual({
      state: { ...editedVideo(), tool: freshVideo().tool },
      lost: 0,
      lostRedactions: 0,
    });
  });

  it("opens uncut with the other edits when the cuts no longer tile the video", () => {
    const input = stored(editedVideo());
    const segments = input["segments"] as Record<string, unknown>[];
    segments[1] = { ...segments[1], start: 1.2 };
    const restored = restoreVideoDocumentState(input, freshVideo());
    expect(restored?.lost).toBe(1);
    expect(restored?.state.segments).toEqual(freshVideo().segments);
    expect(restored?.state.rotation).toBe(90);
    expect(restored?.state.muted).toBe(true);
  });

  it("opens uncut when the video's length changed", () => {
    const restored = restoreVideoDocumentState(stored(editedVideo()), createInitialVideoState(3));
    expect(restored?.lost).toBe(1);
    expect(restored?.state.segments).toEqual(createInitialVideoState(3).segments);
    expect(restored?.state.rotation).toBe(90);
  });

  it("falls back field by field and counts each", () => {
    const input = stored(editedVideo());
    input["rotation"] = 45;
    input["exportFormat"] = "avi";
    const restored = restoreVideoDocumentState(input, freshVideo());
    expect(restored?.lost).toBe(2);
    expect(restored?.state.rotation).toBe(0);
    expect(restored?.state.segments).toEqual(editedVideo().segments);
  });

  // Greptile P1 on PR #31: one damaged clip setting used to reject every clip, so the video
  // reopened uncut and the export brought back footage the user had cut.
  it("keeps the cuts when one clip setting is damaged, and counts only that setting", () => {
    const cut = editedVideo().segments.map((s, i) => (i === 1 ? { ...s, deleted: true } : s));
    const input = stored({ ...editedVideo(), segments: cut });
    const segments = input["segments"] as Record<string, unknown>[];
    segments[0] = { ...segments[0], volume: "bad", speed: 1.5 };
    segments[1] = { ...segments[1], muted: "no" };
    const restored = restoreVideoDocumentState(input, freshVideo());
    expect(restored?.lost).toBe(2);
    expect(restored?.state.segments).toEqual([{ ...cut[0], speed: 1.5 }, cut[1]]);
    expect(restored?.state.rotation).toBe(90);
    segments[1] = { ...segments[1], start: 1.2 };
    const uncut = restoreVideoDocumentState(input, freshVideo());
    expect(uncut?.lost).toBe(1);
    expect(uncut?.state.segments).toEqual(freshVideo().segments);
  });

  it("gives up only on a value that is not a document", () => {
    expect(restoreVideoDocumentState("{", freshVideo())).toBeNull();
    expect(restoreVideoDocumentState(undefined, freshVideo())).toBeNull();
  });
});
