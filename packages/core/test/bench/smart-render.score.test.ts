/**
 * Smart-render score (frozen). For a corpus of edit plans over the frame fixtures' real GOP maps
 * (read by apps/web/bench/make-smart-gops.mjs), asks core's `planSmartRender` which output frames
 * it copies and which it re-encodes, checks the plan could really be spliced, and scores the
 * re-encoded frames above the floor this file computes on its own.
 *
 * A copy segment is valid only when it starts on a keyframe and the packets from that keyframe on,
 * in decode order, present exactly its frames: no B-frame it shows waits on a picture after it, no
 * picture leaks in front of it. It may cross a range edge only where the two ranges meet in the
 * source and both may copy. A range that changes the pixels or the speed, or a codec the container
 * can't take, copies nothing.
 *
 *   SMART_EXCESS <frames re-encoded above the floor, invalid plans costing twice their length>
 *
 * SMART_SET=holdout scores the holdout corpus instead (another seed): the frames-ext fixtures, all
 * H.264, and the smart-holdout fixtures, VP9 WebM built by apps/web/bench/make-smart-fixtures.mjs.
 */
import { afterAll, describe, expect, test } from "vitest";
import * as core from "../../src";
import gops from "./smart-render.gops.json";

type Gop = {
  readonly codec: string;
  readonly frames: number;
  readonly keyframes: readonly number[];
  readonly decode: readonly number[];
};
type CaseRange = { readonly first: number; readonly end: number; readonly speed: number };
type Case = {
  readonly id: string;
  readonly fixture: string;
  readonly format: "mp4" | "webm";
  /** Crop, turn or flip: every frame changes. */
  readonly transform: boolean;
  readonly ranges: readonly CaseRange[];
};
type Segment = { readonly kind: "copy" | "encode"; readonly first: number; readonly end: number };

const GOPS: Readonly<Record<string, Gop>> = gops;
const holdout = process.env.SMART_SET === "holdout";
const FIXTURES = Object.keys(GOPS).filter((name) =>
  holdout
    ? name.startsWith("frames-ext/") || name.startsWith("smart-holdout/")
    : name.startsWith("frames/"),
);
const EXPECTED_CASES = holdout ? 8 * 14 : 7 * 14;

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nativeFormat(codec: string): "mp4" | "webm" {
  return codec === "h264" ? "mp4" : "webm";
}

function buildCases(): Case[] {
  const cases: Case[] = [];
  for (const fixture of FIXTURES) {
    const gop = GOPS[fixture];
    if (gop === undefined) continue;
    const random = rng(
      (holdout ? 7919 : 104729) + fixture.length * 31 + fixture.charCodeAt(fixture.length - 6),
    );
    const n = gop.frames;
    const pick = (lo: number, hi: number) => lo + Math.floor(random() * Math.max(1, hi - lo));
    const keys = gop.keyframes;
    const key = keys[Math.min(1, keys.length - 1)] ?? 0;
    const format = nativeFormat(gop.codec);
    const add = (
      id: string,
      ranges: CaseRange[],
      extra: Partial<Pick<Case, "format" | "transform">> = {},
    ) =>
      cases.push({ id: fixture + " " + id, fixture, format, transform: false, ...extra, ranges });
    const one = (first: number, end: number, speed = 1): CaseRange => ({ first, end, speed });
    const a = pick(1, Math.floor(n / 3));
    const b = pick(Math.floor(n / 2), n - 1);
    const m = pick(a + 2, b - 1);
    add("trim-mid", [one(a, b)]);
    add("trim-key-in", [one(key, pick(key + 1, n))]);
    add("trim-to-end", [one(pick(1, n - 2), n)]);
    add("trim-from-start", [one(0, pick(1, n - 1))]);
    const inGop = pick(1, Math.max(2, (keys[1] ?? n) - 3));
    add("trim-inside-gop", [one(inGop, Math.min(n, inGop + 2))]);
    add("one-frame", [one(m, m + 1)]);
    add("split", [one(a, m), one(m, b)]);
    add("split-speed", [one(a, m), one(m, b, 2)]);
    const c = pick(m + 1, b);
    add("cut", [one(a, m), one(c, b)]);
    const t1 = pick(0, Math.floor(n / 4));
    const t2 = pick(t1 + 2, Math.floor(n / 2));
    const t3 = pick(t2 + 1, Math.floor((3 * n) / 4));
    add("cut-three", [
      one(t1, t2),
      one(t3, pick(t3 + 1, n)),
      one(pick(0, t1 + 1), pick(t1 + 2, t2 + 1)),
    ]);
    add("out-every-phase", [one(key, Math.min(n, key + 1 + pick(1, 7)))]);
    add("transform", [one(a, b)], { transform: true });
    add("other-container", [one(a, b)], { format: format === "mp4" ? "webm" : "mp4" });
    add("whole", [one(0, n)]);
  }
  return cases;
}

function codecCopies(codec: string, format: "mp4" | "webm"): boolean {
  return format === "mp4" ? codec === "h264" : codec === "vp9" || codec === "vp8";
}

/** Frames the packets from keyframe `key` on present, for each count of packets taken. */
function decodeRunEnds(gop: Gop, key: number): number[] {
  const start = gop.decode.indexOf(key);
  const ends: number[] = [];
  const seen = new Set<number>();
  for (let p = start; p < gop.decode.length; p++) {
    const frame = gop.decode[p] ?? -1;
    if (p > start && gop.keyframes.includes(frame) && frame > key) break;
    seen.add(frame);
    let contiguous = true;
    for (let f = key; f < key + seen.size; f++) if (!seen.has(f)) contiguous = false;
    if (contiguous) ends.push(key + seen.size);
  }
  return ends;
}

/** A copy segment [first, end) can be spliced: a keyframe, and a decode run presenting exactly it. */
function copyable(gop: Gop, first: number, end: number): boolean {
  if (!gop.keyframes.includes(first) || gop.decode.indexOf(first) < 0) return false;
  const want = end - first;
  const start = gop.decode.indexOf(first);
  const run = gop.decode.slice(start, start + want);
  if (run.length !== want) return false;
  const set = new Set(run);
  for (let f = first; f < end; f++) if (!set.has(f)) return false;
  return set.size === want;
}

/** Ranges merged where they meet in the source and may both copy. */
function copyRuns(c: Case, gop: Gop): { first: number; end: number; copy: boolean }[] {
  const allowed = !c.transform && codecCopies(gop.codec, c.format);
  const runs: { first: number; end: number; copy: boolean }[] = [];
  for (const r of c.ranges) {
    const copy = allowed && r.speed === 1;
    const last = runs.at(-1);
    if (last !== undefined && last.copy && copy && last.end === r.first) last.end = r.end;
    else runs.push({ first: r.first, end: r.end, copy });
  }
  return runs;
}

function floorFor(c: Case, gop: Gop): number {
  let encoded = 0;
  for (const run of copyRuns(c, gop)) {
    if (!run.copy) {
      encoded += run.end - run.first;
      continue;
    }
    let copied = 0;
    for (const key of gop.keyframes) {
      if (key < run.first || key >= run.end) continue;
      const best = Math.max(key, ...decodeRunEnds(gop, key).filter((e) => e <= run.end));
      copied += best - key;
    }
    encoded += run.end - run.first - copied;
  }
  return encoded;
}

function parseSegments(value: unknown): Segment[] | string {
  if (!Array.isArray(value)) return "not an array";
  const out: Segment[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) return "segment not an object";
    const kind: unknown = Reflect.get(item, "kind");
    const first: unknown = Reflect.get(item, "first");
    const end: unknown = Reflect.get(item, "end");
    if (
      (kind !== "copy" && kind !== "encode") ||
      !Number.isInteger(first) ||
      !Number.isInteger(end)
    )
      return "malformed segment";
    if (typeof first !== "number" || typeof end !== "number" || end <= first)
      return "empty segment";
    out.push({ kind, first, end });
  }
  return out;
}

/** Why the plan can't be spliced, or null when it can. */
function invalidity(c: Case, gop: Gop, segments: readonly Segment[]): string | null {
  const want = c.ranges.flatMap((r) =>
    Array.from({ length: r.end - r.first }, (_, i) => r.first + i),
  );
  const got = segments.flatMap((s) =>
    Array.from({ length: s.end - s.first }, (_, i) => s.first + i),
  );
  if (want.length !== got.length || want.some((f, i) => got[i] !== f))
    return "frames differ from the edit";
  const runs = copyRuns(c, gop);
  for (const s of segments) {
    if (s.kind !== "copy") continue;
    if (!runs.some((r) => r.copy && r.first <= s.first && s.end <= r.end))
      return "copies frames that change or cross a cut: " + s.first + "-" + s.end;
    if (!copyable(gop, s.first, s.end))
      return "copy " + s.first + "-" + s.end + " can't be spliced";
  }
  return null;
}

const planner: unknown = Reflect.get(core, "planSmartRender");
const cases = buildCases();
const rows: {
  id: string;
  frames: number;
  encoded: number;
  floor: number;
  cost: number;
  why: string | null;
}[] = [];

describe("smart-render score", () => {
  test("case list is complete and every fixture whose codec can be copied has cases that copy", () => {
    expect(cases.length).toBe(EXPECTED_CASES);
    const floors = cases.map((c) => {
      const gop = GOPS[c.fixture];
      return gop === undefined ? -1 : floorFor(c, gop);
    });
    expect(floors.every((f) => f >= 0)).toBe(true);
    const copying = new Set(
      cases
        .filter((c, i) => (floors[i] ?? 0) < c.ranges.reduce((n, r) => n + r.end - r.first, 0))
        .map((c) => c.fixture),
    );
    const copyCodec = new Set(
      cases
        .filter((c) => {
          const gop = GOPS[c.fixture];
          return gop !== undefined && !c.transform && codecCopies(gop.codec, c.format);
        })
        .map((c) => c.fixture),
    );
    expect(copyCodec.size).toBeGreaterThan(0);
    expect([...copyCodec].filter((f) => !copying.has(f))).toEqual([]);
  });

  for (const c of cases) {
    test(`${c.id}`, () => {
      const gop = GOPS[c.fixture];
      expect(gop).toBeDefined();
      if (gop === undefined) return;
      const frames = c.ranges.reduce((n, r) => n + r.end - r.first, 0);
      const floor = floorFor(c, gop);
      const allowed = !c.transform && codecCopies(gop.codec, c.format);
      let segments: Segment[] | string = "planSmartRender is missing";
      if (typeof planner === "function") {
        try {
          segments = parseSegments(
            planner({
              gop: { keyframes: gop.keyframes, decode: gop.decode },
              ranges: c.ranges.map((r) => ({
                first: r.first,
                end: r.end,
                copy: allowed && r.speed === 1,
              })),
            }),
          );
        } catch (cause) {
          segments = "threw: " + String(cause);
        }
      }
      const why = typeof segments === "string" ? segments : invalidity(c, gop, segments);
      const encoded =
        typeof segments === "string" || why !== null
          ? frames
          : segments.filter((s) => s.kind === "encode").reduce((n, s) => n + s.end - s.first, 0);
      const cost =
        typeof segments === "string" && segments === "planSmartRender is missing"
          ? frames - floor
          : why !== null
            ? 2 * frames
            : encoded - floor;
      rows.push({ id: c.id, frames, encoded, floor, cost, why });
      expect(why ?? "").toBe("");
      expect(encoded).toBe(floor);
    });
  }

  afterAll(() => {
    const frames = rows.reduce((n, r) => n + r.frames, 0);
    const encoded = rows.reduce((n, r) => n + r.encoded, 0);
    const floor = rows.reduce((n, r) => n + r.floor, 0);
    const failing =
      rows.filter((r) => r.cost !== 0 || r.why !== null).length + (EXPECTED_CASES - rows.length);
    const excess = rows.reduce((n, r) => n + r.cost, 0) + 1000 * (EXPECTED_CASES - rows.length);
    process.stdout.write(
      "\n" +
        (holdout ? "holdout " : "") +
        "cases " +
        rows.length +
        "/" +
        EXPECTED_CASES +
        ", failing " +
        failing +
        ", re-encoded " +
        encoded +
        "/" +
        frames +
        " frames (floor " +
        floor +
        ", " +
        ((100 * floor) / Math.max(1, frames)).toFixed(1) +
        "%)\n" +
        "SMART_EXCESS " +
        excess +
        "\n",
    );
  });
});
