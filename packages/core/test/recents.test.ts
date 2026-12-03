import { describe, expect, it } from "vitest";
import {
  formatRelativeTime,
  MAX_RECENT_PROJECTS,
  recentToEvict,
  recentToPrune,
  sortRecent,
} from "../src/index";

const entries = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ id: `p${i}`, updatedAt: 1000 + i }));

describe("recent projects", () => {
  it("sorts newest first with a stable tie order", () => {
    const sorted = sortRecent([
      { id: "b", updatedAt: 5 },
      { id: "a", updatedAt: 5 },
      { id: "c", updatedAt: 9 },
    ]);
    expect(sorted.map((e) => e.id)).toEqual(["c", "a", "b"]);
  });

  it("keeps the newest projects up to the limit", () => {
    expect(
      recentToPrune({ entries: entries(MAX_RECENT_PROJECTS), max: MAX_RECENT_PROJECTS }),
    ).toEqual([]);
    expect(recentToPrune({ entries: entries(14), max: MAX_RECENT_PROJECTS })).toEqual(["p1", "p0"]);
  });

  it("never prunes the project just saved, even when it is the oldest", () => {
    const pruned = recentToPrune({ entries: entries(13), max: 12, keep: "p0" });
    expect(pruned).toEqual(["p1"]);
    expect(recentToPrune({ entries: entries(3), max: 0, keep: "p1" })).toEqual(["p2", "p0"]);
  });

  it("frees space with just enough of the oldest other projects", () => {
    const sized = entries(4).map((e) => ({ ...e, bytes: 100 }));
    expect(recentToEvict({ entries: sized, keep: "p0", need: 1 })).toEqual(["p1"]);
    expect(recentToEvict({ entries: sized, keep: "p3", need: 150 })).toEqual(["p0", "p1"]);
    expect(recentToEvict({ entries: sized, keep: "p3", need: 300 })).toEqual(["p0", "p1", "p2"]);
  });

  it("drops nothing when even every other project can't make room", () => {
    const sized = entries(3).map((e) => ({ ...e, bytes: 100 }));
    expect(recentToEvict({ entries: sized, keep: "p2", need: 201 })).toBeNull();
    expect(recentToEvict({ entries: sized.slice(0, 1), keep: "p0", need: 1 })).toBeNull();
  });

  it("never counts on a project of unknown size to free space", () => {
    const sized = [
      { id: "old", updatedAt: 1, bytes: 0 },
      { id: "mid", updatedAt: 2, bytes: 100 },
      { id: "new", updatedAt: 3, bytes: 100 },
    ];
    expect(recentToEvict({ entries: sized, keep: "new", need: 50 })).toEqual(["old", "mid"]);
    expect(recentToEvict({ entries: sized, keep: "new", need: 101 })).toBeNull();
  });
});

describe("formatRelativeTime", () => {
  const now = new Date(2026, 10, 23, 12, 0, 0).getTime();
  it.each([
    [0, "Just now"],
    [59_000, "Just now"],
    [-5_000, "Just now"],
    [2 * 60_000, "2m ago"],
    [59 * 60_000, "59m ago"],
    [60 * 60_000, "1h ago"],
    [23 * 3_600_000, "23h ago"],
    [3 * 86_400_000, "3d ago"],
  ])("%d ms ago reads %s", (elapsed, expected) => {
    expect(formatRelativeTime({ time: now - elapsed, now })).toBe(expected);
  });

  it("shows the date after a week, with the year when it differs", () => {
    expect(formatRelativeTime({ time: new Date(2026, 2, 4).getTime(), now })).toBe("Mar 4");
    expect(formatRelativeTime({ time: new Date(2025, 11, 31).getTime(), now })).toBe(
      "Dec 31, 2025",
    );
  });
});
