import { describe, expect, it } from "vitest";
import { parseFixtureArgs } from "../bench/fixture-args.mjs";

describe("format fixture generator arguments", () => {
  it("rebuilds every set by default or the one --set names", () => {
    expect(parseFixtureArgs([])).toEqual({ kind: "ok", set: "all" });
    for (const set of ["main", "holdout", "all"] as const) {
      expect(parseFixtureArgs(["--set", set])).toEqual({ kind: "ok", set });
    }
  });

  it.each([
    [["--set=main"]],
    [["--set=typo"]],
    [["--set", "holdot"]],
    [["--set"]],
    [["--set", ""]],
    [["--set", "main", "--set", "typo"]],
    [["--set", "main", "--set", "main"]],
    [["--set", "main", "--force"]],
    [["holdout"]],
  ])("rejects %j before anything is deleted", (args) => {
    expect(parseFixtureArgs(args).kind).toBe("invalid");
  });
});
