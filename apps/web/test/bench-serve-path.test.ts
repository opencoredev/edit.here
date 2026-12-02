import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveServedPath } from "../bench/serve-path.mjs";

const dist = path.resolve("/work/apps/web/dist");

describe("fault-matrix bench server path check", () => {
  it("serves files inside dist", () => {
    expect(resolveServedPath(dist, "/")).toBe(path.join(dist, "/"));
    expect(resolveServedPath(dist, "/assets/index.js")).toBe(path.join(dist, "assets/index.js"));
    expect(resolveServedPath(dist, "/a/../index.html")).toBe(path.join(dist, "index.html"));
  });

  it("rejects a sibling folder that only shares the prefix, such as dist-evil", () => {
    expect(resolveServedPath(dist, "/..%2fdist-evil/secret.txt")).toBeNull();
    expect(resolveServedPath(dist, "/%2e%2e/dist-backup/notes.txt")).toBeNull();
    expect(resolveServedPath("/work/fixtures", "/..%2ffixtures-evil/x")).toBeNull();
  });

  it("rejects paths that climb out of dist", () => {
    expect(resolveServedPath(dist, "/..%2f..%2fpackage.json")).toBeNull();
    expect(resolveServedPath(dist, "/%2e%2e")).toBeNull();
  });

  it("rejects a malformed escape instead of throwing", () => {
    expect(() => resolveServedPath(dist, "/%zz")).not.toThrow();
    expect(resolveServedPath(dist, "/%zz")).toBeNull();
  });
});
