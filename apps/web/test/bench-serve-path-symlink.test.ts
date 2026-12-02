import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveServedPath, servedFileInside } from "../bench/serve-path.mjs";

describe("fault-matrix bench server on disk", () => {
  let root = "";
  let dist = "";

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "serve-path-"));
    dist = path.join(root, "dist");
    mkdirSync(dist);
    writeFileSync(path.join(dist, "index.html"), "app");
    mkdirSync(path.join(root, "outside"));
    writeFileSync(path.join(root, "outside", "secret.txt"), "secret");
    symlinkSync(path.join(root, "outside"), path.join(dist, "link"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("serves a real file inside dist", () => {
    const file = resolveServedPath(dist, "/index.html");
    expect(file).not.toBeNull();
    expect(servedFileInside(dist, file ?? "")).toBe(true);
  });

  it("refuses a file reached through a symlink that leaves dist", () => {
    const file = resolveServedPath(dist, "/link/secret.txt");
    expect(file).toBe(path.join(dist, "link", "secret.txt"));
    expect(servedFileInside(dist, file ?? "")).toBe(false);
  });

  it("refuses a file that does not exist", () => {
    expect(servedFileInside(dist, path.join(dist, "missing.js"))).toBe(false);
  });
});
