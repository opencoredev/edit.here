import { Option } from "effect";
import { describe, expect, it } from "vitest";
import { decodeVisitState } from "../src/lib/star-prompt";
import { decodeExtra, decodeHeader, decodeLegacyHeader } from "../src/lib/workspace-store";
import * as reference from "./fixtures/stored-records-reference";

// The stored-record decoders must accept, reject and copy IndexedDB and localStorage records
// exactly as the Effect Schema version did: same fields, same key order, same Blob objects.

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

function canonical(value: unknown): string {
  const ids = new Map<object, number>();
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "number" && (Object.is(v, -0) || !Number.isFinite(v))) {
      return `#${Object.is(v, -0) ? "-0" : String(v)}`;
    }
    if (v === undefined) return "#undefined";
    if (typeof v === "function") return "#function";
    if (v instanceof Blob) {
      if (!ids.has(v)) ids.set(v, ids.size);
      return `#blob${ids.get(v)}`;
    }
    if (v instanceof Date) return `#date${Object.keys(v).join(",")}`;
    return v;
  });
}

const ODD: readonly (() => unknown)[] = [
  () => undefined,
  () => null,
  () => Number.NaN,
  () => Number.NEGATIVE_INFINITY,
  () => -0,
  () => 0,
  () => 7,
  () => "",
  () => "x",
  () => "image",
  () => "video",
  () => "pdf",
  () => true,
  () => [],
  () => ["a", "b"],
  () => ["a", 1],
  () => ({}),
  () => ({ a: "b" }),
  () => ({ a: 1 }),
  () => new Blob(["odd"]),
  () => new Date(0),
  () => () => 1,
];

function paths(value: unknown, prefix: (string | number)[] = []): (string | number)[][] {
  const out: (string | number)[][] = [prefix];
  if (value instanceof Blob) return out;
  if (Array.isArray(value)) value.forEach((v, i) => out.push(...paths(v, [...prefix, i])));
  else if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) out.push(...paths(v, [...prefix, k]));
  }
  return out;
}

/** Edits `doc` in place at one to three random paths, or swaps it for an odd value. */
function mutate(doc: Record<string, unknown>, rand: () => number): unknown {
  const all = paths(doc).slice(1);
  const edits = 1 + Math.floor(rand() * 3);
  for (let e = 0; e < edits; e += 1) {
    const path = all[Math.floor(rand() * all.length)];
    if (path === undefined) break;
    let parent: unknown = doc;
    for (const key of path.slice(0, -1)) {
      if (typeof parent !== "object" || parent === null) break;
      parent = (parent as Record<string | number, unknown>)[key];
    }
    if (typeof parent !== "object" || parent === null || parent instanceof Blob) continue;
    const target = parent as Record<string | number, unknown>;
    const last = path.at(-1)!;
    const roll = rand();
    if (roll < 0.15) delete target[last];
    else if (roll < 0.2) target[last] = undefined;
    else if (roll < 0.3) target[`extra${e}`] = "1";
    else target[last] = ODD[Math.floor(rand() * ODD.length)]!();
  }
  return rand() < 0.02 ? ODD[Math.floor(rand() * ODD.length)]!() : doc;
}

const meta = (rand: () => number) => ({
  id: "m1",
  name: "photo.png",
  mimeType: "image/png",
  size: Math.floor(rand() * 1e6),
  kind: rand() < 0.5 ? "image" : "video",
});

const header = (rand: () => number): Record<string, unknown> => ({
  id: "p1",
  meta: meta(rand),
  fileName: "photo.png",
  fileType: "image/png",
  state: { crop: { x: 0, y: 0 }, list: [1, 2] },
  extraFileIds: ["e1", "e2"],
  fileToken: "t0",
  extraTokens: { e1: "t1", e2: "t2", 3: "t3" },
  thumbnail: rand() < 0.5 ? null : "data:image/png;base64,AAAA",
  updatedAt: rand() * 1e12,
  ...(rand() < 0.5 ? { writeId: "w1" } : {}),
});

const legacyHeader = (rand: () => number): Record<string, unknown> => ({
  id: "p1",
  meta: meta(rand),
  fileName: "photo.png",
  fileType: "image/png",
  state: [1, "two"],
  extraFileIds: ["e1"],
  ...(rand() < 0.5 ? { blobTokens: { "active:file": "t0", "extra:e1": "t1" } } : {}),
  updatedAt: rand() * 1e12,
});

const extra = (): Record<string, unknown> => ({
  id: "e1",
  name: "logo.png",
  type: "image/png",
  blob: new Blob(["bytes"]),
});

const visit = (rand: () => number): Record<string, unknown> => ({
  visits: Math.floor(rand() * 5) - 1,
  dismissed: rand() < 0.5,
});

/** A decoder's result as an Option, whether it returns one or the value or null. */
function asOption(result: unknown): Option.Option<unknown> {
  if (Option.isOption(result)) return result;
  return result === null ? Option.none() : Option.some(result);
}

function agree(
  make: (rand: () => number) => Record<string, unknown>,
  decode: (input: unknown) => unknown,
  old: (input: unknown) => Option.Option<unknown>,
  seed: number,
) {
  const rand = rng(seed);
  const mismatches: string[] = [];
  let accepted = 0;
  for (let i = 0; i < 20000; i += 1) {
    const input = i % 10 === 0 ? make(rand) : mutate(make(rand), rand);
    const want = old(input);
    const got = asOption(decode(input));
    if (Option.isSome(want)) accepted += 1;
    const a = Option.isSome(got) ? canonical(got.value) : "none";
    const b = Option.isSome(want) ? canonical(want.value) : "none";
    const sameState =
      Option.isNone(got) ||
      Option.isNone(want) ||
      Object.is(
        (got.value as { state?: unknown }).state,
        (want.value as { state?: unknown }).state,
      );
    if (a !== b || !sameState) mismatches.push(`input ${canonical(input)}\n got ${a}\nwant ${b}`);
  }
  return { mismatches: mismatches.slice(0, 3), accepted };
}

describe("stored-record decoders match the Effect Schema reference", () => {
  it("project headers", () => {
    const result = agree(header, decodeHeader, reference.decodeHeader, 11);
    expect(result.mismatches).toEqual([]);
    expect(result.accepted).toBeGreaterThan(2000);
  });
  it("legacy headers", () => {
    const result = agree(legacyHeader, decodeLegacyHeader, reference.decodeLegacyHeader, 12);
    expect(result.mismatches).toEqual([]);
    expect(result.accepted).toBeGreaterThan(2000);
  });
  it("extra files", () => {
    const result = agree(extra, decodeExtra, reference.decodeExtra, 13);
    expect(result.mismatches).toEqual([]);
    expect(result.accepted).toBeGreaterThan(2000);
  });
  it("visit state", () => {
    const result = agree(visit, decodeVisitState, reference.decodeVisitState, 14);
    expect(result.mismatches).toEqual([]);
    expect(result.accepted).toBeGreaterThan(2000);
  });
});
