import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build, type Rollup } from "vite";
import { describe, expect, it } from "vitest";
import {
  libheifNotice,
  libheifNoticePlugin,
  SOURCE_REVISION_SLOT,
  sourceRevision,
} from "../libheif-notice";

const template = readFileSync(
  fileURLToPath(new URL("../licenses/libheif.txt", import.meta.url)),
  "utf8",
);
const appDir = fileURLToPath(new URL("..", import.meta.url));
const sha = "0123456789abcdef0123456789abcdef01234567";

describe("the libheif notice", () => {
  it("names a Vercel deploy's exact commit and links its source", () => {
    const revision = sourceRevision(
      {
        VERCEL_GIT_COMMIT_SHA: sha,
        VERCEL_GIT_PROVIDER: "github",
        VERCEL_GIT_REPO_OWNER: "someone",
        VERCEL_GIT_REPO_SLUG: "edit.here",
      },
      appDir,
    );
    expect(revision).toEqual({ repo: "someone/edit.here", commit: sha, uncommitted: false });
    const notice = libheifNotice(template, revision);
    expect(notice).not.toContain(SOURCE_REVISION_SLOT);
    expect(notice).toContain(`built from commit ${sha}:`);
    expect(notice).toContain(`https://github.com/someone/edit.here/tree/${sha}`);
    expect(notice).toContain(`https://github.com/someone/edit.here/archive/${sha}.tar.gz`);
    expect(notice).not.toContain("main branch");
  });

  it("falls back to the checkout's HEAD outside Vercel", () => {
    const revision = sourceRevision({}, appDir);
    expect(revision?.repo).toBe("opencoredev/edit.here");
    expect(revision?.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it("offers the source on request when the commit is unknown", () => {
    const notice = libheifNotice(template, null);
    expect(notice).not.toContain(SOURCE_REVISION_SLOT);
    expect(notice).toContain("did not record the commit");
  });

  it("refuses a template without the commit slot", () => {
    expect(() => libheifNotice("no slot", null)).toThrow(SOURCE_REVISION_SLOT);
  });
});

/** Builds the fixture app, whose lazy chunk imports the notice the way the HEIF decoder does. */
async function buildFrom(commit: string): Promise<Rollup.OutputBundle[string][]> {
  const fixture = fileURLToPath(new URL("./fixtures/libheif-notice/", import.meta.url));
  const result = await build({
    configFile: false,
    logLevel: "silent",
    root: fixture,
    plugins: [libheifNoticePlugin({ VERCEL_GIT_COMMIT_SHA: commit })],
    build: {
      write: false,
      minify: false,
      rolldownOptions: { input: `${fixture}entry.ts`, preserveEntrySignatures: "strict" },
    },
  });
  if (Array.isArray(result) || !("output" in result)) throw new Error("expected one build output");
  return result.output;
}

describe("each build's libheif notice", () => {
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);

  it("ships in the lazy chunk, so an editor left open after a deploy names its own commit", async () => {
    const [a, b] = await Promise.all([buildFrom(shaA), buildFrom(shaB)]);
    for (const [output, own, other] of [
      [a, shaA, shaB],
      [b, shaB, shaA],
    ] as const) {
      const chunks = output.filter((file) => file.type === "chunk");
      const entry = chunks.find((chunk) => chunk.isEntry);
      const lazy = chunks.find((chunk) => chunk.isDynamicEntry);
      expect(entry?.code).not.toContain("built from commit");
      expect(lazy?.code).toContain(`built from commit ${own}:`);
      expect(lazy?.code).toContain(`/tree/${own}`);
      expect(lazy?.code).not.toContain(other);
      const file = output.find((asset) => asset.fileName === "licenses/libheif.txt");
      expect(file?.type === "asset" ? file.source : null).toBe(
        libheifNotice(template, { repo: "opencoredev/edit.here", commit: own, uncommitted: false }),
      );
    }
  });
});
