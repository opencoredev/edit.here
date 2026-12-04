import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { libheifNotice, SOURCE_REVISION_SLOT, sourceRevision } from "../libheif-notice";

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
