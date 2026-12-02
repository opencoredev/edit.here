import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import {
  createInitialImageState,
  createInitialVideoState,
  parseImageDocumentState,
  parseVideoDocumentState,
} from "../src/index";
import * as reference from "./fixtures/persist-schema-reference";

// The restore parsers must accept, reject and normalize stored state exactly as the Effect
// Schema version did. Valid documents are mutated at random paths with odd values, and both
// versions must agree on every one, down to key order and -0.

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Json = unknown;

function canonical(value: Json): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "number" && (Object.is(v, -0) || !Number.isFinite(v)))
      return `#${Object.is(v, -0) ? "-0" : String(v)}`;
    if (v === undefined) return "#undefined";
    return v;
  });
}

const ODD: readonly (() => Json)[] = [
  () => undefined,
  () => null,
  () => Number.NaN,
  () => Number.POSITIVE_INFINITY,
  () => -0,
  () => 0,
  () => 1,
  () => 90,
  () => 1e-9,
  () => -3.5,
  () => "",
  () => "x",
  () => "pen",
  () => "image",
  () => "azure",
  () => "hyper",
  () => "custom",
  () => "blur",
  () => "image/png",
  () => "mp4",
  () => "trim",
  () => true,
  () => false,
  () => [],
  () => ({}),
  () => [{ x: 0.5, y: 0.5 }],
  () => {
    const sparse: unknown[] = [1];
    sparse[2] = 2;
    return sparse;
  },
  () => ({ x: 0.1, y: 0.1, width: 0.5, height: 0.5 }),
  () => ({ x: 0.1, y: 0.1, width: 0, height: 0.5 }),
  () => ({ x: 0.9, y: -0.2, width: 0.5, height: 2 }),
];

function paths(value: Json, prefix: (string | number)[] = []): (string | number)[][] {
  const out: (string | number)[][] = [prefix];
  if (Array.isArray(value)) value.forEach((v, i) => out.push(...paths(v, [...prefix, i])));
  else if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) out.push(...paths(v, [...prefix, k]));
  }
  return out;
}

function mutate(doc: Json, rand: () => number): Json {
  const copy = structuredClone(doc);
  const all = paths(copy).slice(1);
  const edits = 1 + Math.floor(rand() * 3);
  let root: Json = copy;
  for (let e = 0; e < edits; e += 1) {
    const path = all[Math.floor(rand() * all.length)];
    if (path === undefined) break;
    let parent: Json = root;
    for (const key of path.slice(0, -1)) {
      if (typeof parent !== "object" || parent === null) break;
      parent = (parent as Record<string | number, Json>)[key];
    }
    if (typeof parent !== "object" || parent === null) continue;
    const target = parent as Record<string | number, Json>;
    const last = path.at(-1)!;
    const roll = rand();
    if (roll < 0.15) delete target[last];
    else if (roll < 0.2) target[last] = undefined;
    else if (roll < 0.25) target[`extra${e}`] = 1;
    else if (roll < 0.3 && Array.isArray(target))
      target.length = Math.floor(rand() * target.length);
    else target[last] = ODD[Math.floor(rand() * ODD.length)]!();
  }
  if (rand() < 0.02) root = ODD[Math.floor(rand() * ODD.length)]!();
  return root;
}

function imageDoc(rand: () => number): Json {
  const p = () => ({ x: rand(), y: rand() });
  const r = () => ({ x: rand() * 0.5, y: rand() * 0.5, width: rand() * 0.5, height: rand() * 0.5 });
  const base = createInitialImageState();
  return {
    ...base,
    tool: "select",
    rotation: 270,
    flipX: true,
    crop: r(),
    redactions: [{ id: "r1", rect: r(), style: "pixelate", intensity: 0.4 }],
    selectedRedactionId: rand() < 0.5 ? "r1" : "gone",
    selectedAnnotationId: rand() < 0.5 ? "i1" : "a1",
    frame: { ...base.frame, preset: rand() < 0.5 ? "ember" : "lagoon" },
    annotations: [
      { id: "a1", color: "#fff", size: 0.01, kind: "pen", points: [p(), p(), p()] },
      { id: "a2", color: "#fff", size: 0.01, kind: "highlighter", points: [p()] },
      { id: "a3", color: "#000", size: 0.02, kind: "arrow", from: p(), to: p() },
      { id: "a4", color: "#000", size: 0.02, kind: "rectangle", rect: r() },
      { id: "a5", color: "#000", size: 0.02, kind: "text", at: p(), text: "hi" },
      {
        id: "i1",
        kind: "image",
        assetId: "asset1",
        rect: r(),
        naturalWidth: 10,
        naturalHeight: 20,
        radius: 2,
        crop: r(),
      },
      {
        id: "i2",
        kind: "image",
        assetId: "missing",
        rect: r(),
        naturalWidth: 10,
        naturalHeight: 20,
        radius: 0,
      },
      {
        id: "i3",
        kind: "image",
        assetId: "asset1",
        rect: r(),
        naturalWidth: 10,
        naturalHeight: 20,
        radius: 0,
      },
    ],
  };
}

function videoDoc(rand: () => number): Json {
  const base = createInitialVideoState(10);
  const cut = 2 + rand() * 6;
  return {
    ...base,
    tool: "speed",
    segments: [
      { id: "s1", start: 0, end: cut, deleted: false, speed: 2, volume: 1.5 },
      { id: "s2", start: cut, end: 10, deleted: true, muted: true },
    ],
    crop: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
    rotation: 90,
    speed: 3,
    volume: 0.5,
    fadeIn: 1,
    fadeOut: 9,
  };
}

describe("restore parsers match the Effect Schema reference", () => {
  it("image documents", () => {
    const rand = rng(1);
    const assets = new Set(["asset1"]);
    let accepted = 0;
    const mismatches: string[] = [];
    for (let i = 0; i < 20000; i += 1) {
      const input = i % 10 === 0 ? imageDoc(rand) : mutate(imageDoc(rand), rand);
      const want = reference.parseImageDocumentState(structuredClone(input), assets);
      const got = parseImageDocumentState(structuredClone(input), assets);
      if (want !== null) accepted += 1;
      if (!isDeepStrictEqual(got, want) || canonical(got) !== canonical(want)) {
        mismatches.push(
          `input ${canonical(input)}\n got ${canonical(got)}\nwant ${canonical(want)}`,
        );
      }
    }
    expect(mismatches.slice(0, 3)).toEqual([]);
    expect(accepted).toBeGreaterThan(2000);
  });

  it("video documents", () => {
    const rand = rng(2);
    let accepted = 0;
    const mismatches: string[] = [];
    for (let i = 0; i < 20000; i += 1) {
      const input = i % 10 === 0 ? videoDoc(rand) : mutate(videoDoc(rand), rand);
      const duration = rand() < 0.9 ? 10 : 9;
      const want = reference.parseVideoDocumentState(structuredClone(input), duration);
      const got = parseVideoDocumentState(structuredClone(input), duration);
      if (want !== null) accepted += 1;
      if (!isDeepStrictEqual(got, want) || canonical(got) !== canonical(want)) {
        mismatches.push(
          `input ${canonical(input)}\n got ${canonical(got)}\nwant ${canonical(want)}`,
        );
      }
    }
    expect(mismatches.slice(0, 3)).toEqual([]);
    expect(accepted).toBeGreaterThan(2000);
  });
});
