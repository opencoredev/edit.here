import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Plugin } from "vite";

/** The commit a build is made from and the GitHub repository that holds it. */
export interface SourceRevision {
  readonly repo: string;
  readonly commit: string;
  /** The checkout also had changes that were not committed (local builds only). */
  readonly uncommitted: boolean;
}

/** Where the template takes the build's commit. */
export const SOURCE_REVISION_SLOT = "{{SOURCE_REVISION}}";

const REPO = "opencoredev/edit.here";
const COMMIT = /^[0-9a-f]{40}$/;

/**
 * The commit this build is made from. On Vercel that is the deployed commit and repository it
 * names at build time; elsewhere the git checkout at `cwd`. Null when neither is known.
 */
export function sourceRevision(
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
): SourceRevision | null {
  const deployed = env["VERCEL_GIT_COMMIT_SHA"];
  if (deployed !== undefined && COMMIT.test(deployed)) {
    const owner = env["VERCEL_GIT_REPO_OWNER"];
    const slug = env["VERCEL_GIT_REPO_SLUG"];
    const github = env["VERCEL_GIT_PROVIDER"] === "github" && owner && slug;
    return { repo: github ? `${owner}/${slug}` : REPO, commit: deployed, uncommitted: false };
  }
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  try {
    const commit = git("rev-parse", "HEAD");
    if (!COMMIT.test(commit)) return null;
    return { repo: REPO, commit, uncommitted: git("status", "--porcelain") !== "" };
  } catch {
    return null;
  }
}

/** The libheif notice with the build's commit and links to its exact source written in. */
export function libheifNotice(template: string, revision: SourceRevision | null): string {
  if (!template.includes(SOURCE_REVISION_SLOT)) {
    throw new Error(
      `The libheif notice has no ${SOURCE_REVISION_SLOT} slot for the build's commit`,
    );
  }
  const text =
    revision === null
      ? [
          "This copy of the site did not record the commit it was built from; ask at",
          "https://github.com/opencoredev/edit.here/issues and we will provide its exact source.",
        ]
      : [
          `This copy of the site was built from commit ${revision.commit}${
            revision.uncommitted ? " with changes that were not committed" : ""
          }:`,
          `  Source: https://github.com/${revision.repo}/tree/${revision.commit}`,
          `  Download: https://github.com/${revision.repo}/archive/${revision.commit}.tar.gz`,
        ];
  return template.replace(SOURCE_REVISION_SLOT, text.join("\n"));
}

/** The module the lazy HEIF decoder imports its build's notice text from. */
export const LIBHEIF_NOTICE_MODULE = "virtual:libheif-notice";

/**
 * Builds the libheif notice with the commit this build is made from and links to that exact source
 * written in (LGPL-3.0 section 4(d)(0)). The text goes into the lazy HEIF decoder chunk as
 * `virtual:libheif-notice`, so an editor that is still open after a newer deploy shows its own
 * build's notice, not the newest one. `/licenses/libheif.txt` carries the same text for readers
 * outside the app; the editor never links to it.
 */
export function libheifNoticePlugin(env: Readonly<Record<string, string | undefined>>): Plugin {
  const fileName = "licenses/libheif.txt";
  const resolvedId = `\0${LIBHEIF_NOTICE_MODULE}`;
  const notice = () =>
    libheifNotice(
      readFileSync(new URL(`./${fileName}`, import.meta.url), "utf8"),
      sourceRevision(env, import.meta.dirname),
    );
  let built: string | undefined;
  return {
    name: "edit-here-libheif-notice",
    buildStart() {
      built = undefined;
    },
    resolveId(id) {
      return id === LIBHEIF_NOTICE_MODULE ? resolvedId : null;
    },
    load(id) {
      if (id !== resolvedId) return null;
      built ??= notice();
      return `export default ${JSON.stringify(built)};`;
    },
    configureServer(server) {
      server.middlewares.use(`/${fileName}`, (_request, response) => {
        response.setHeader("Content-Type", "text/plain; charset=utf-8");
        response.end(notice());
      });
    },
    generateBundle() {
      built ??= notice();
      this.emitFile({ type: "asset", fileName, source: built });
    },
  };
}
