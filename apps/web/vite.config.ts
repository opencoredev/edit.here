import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { Plugin as PostcssPlugin } from "postcss";
import { defineConfig, type Plugin } from "vite";
import { libheifNotice, sourceRevision } from "./libheif-notice";
import { publicFiles, serviceWorkerSource, vercelRedirects } from "./offline-sw";

const require = createRequire(import.meta.url);

/**
 * Emits `sw.js`, which precaches every file the deploy serves (the build and all of `public/`) on
 * the first visit, so each page opens offline as itself and both editors work with the network
 * off. See `offline-sw.ts`.
 */
function offlineServiceWorker(): Plugin {
  let publicDir = "";
  return {
    name: "edit-here-offline-sw",
    apply: "build",
    configResolved(config) {
      publicDir = config.publicDir;
    },
    // After Vite's HTML plugin, so the bundle holds index.html.
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const built = Object.values(bundle)
          .filter((output) => !output.fileName.endsWith(".map"))
          .map((output) => ({
            name: output.fileName,
            content: output.type === "chunk" ? output.code : output.source,
          }));
        const copied = publicDir === "" ? [] : publicFiles(publicDir);
        this.emitFile({
          type: "asset",
          fileName: "sw.js",
          source: serviceWorkerSource({
            files: [...built, ...copied],
            redirects: vercelRedirects(
              JSON.parse(readFileSync(new URL("../../vercel.json", import.meta.url), "utf8")),
            ),
          }),
        });
      },
    },
  };
}

/**
 * Serves `/licenses/libheif.txt`, the HEIF decoder's notice, with the commit this build is made
 * from and links to that exact source written in (LGPL-3.0 section 4(d)(0)), so every deploy,
 * previews included, names its own source. The service worker precaches it like any other file.
 */
function libheifLicenseNotice(): Plugin {
  const fileName = "licenses/libheif.txt";
  const notice = () =>
    libheifNotice(
      readFileSync(new URL(`./${fileName}`, import.meta.url), "utf8"),
      sourceRevision(process.env, import.meta.dirname),
    );
  return {
    name: "edit-here-libheif-notice",
    configureServer(server) {
      server.middlewares.use(`/${fileName}`, (_request, response) => {
        response.setHeader("Content-Type", "text/plain; charset=utf-8");
        response.end(notice());
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName, source: notice() });
    },
  };
}

/** The `ui-*` classes an element needs to match: those outside attribute selectors and `:not()`-style arguments. */
function requiredUiClasses(selector: string): string[] {
  let rest = selector.replace(/\[[^\]]*\]/g, "");
  for (let previous = ""; previous !== rest;) {
    previous = rest;
    rest = rest.replace(/:[\w-]+\([^()]*\)/g, "");
  }
  return [...rest.matchAll(/\.(ui-[\w-]+)/g)].map((match) => match[1] ?? "");
}

/** Every `ui-*` token the app's own sources and page write, which is where Graphical's class names live. */
function sourceUiTokens(appDir: string): Set<string> {
  const tokens = new Set<string>();
  const add = (text: string) => {
    for (const token of text.match(/ui-[\w-]+/g) ?? []) tokens.add(token);
  };
  add(readFileSync(path.join(appDir, "index.html"), "utf8"));
  const srcDir = path.join(appDir, "src");
  for (const name of readdirSync(srcDir, { recursive: true, encoding: "utf8" })) {
    if (/\.tsx?$/.test(name)) add(readFileSync(path.join(srcDir, name), "utf8"));
  }
  return tokens;
}

/**
 * Graphical's styles.css styles every component in its catalog. In builds, a PostCSS pass drops
 * each selector that needs a `ui-*` class the app's sources and page never write, so it could never
 * match. It runs while Vite compiles the CSS, before any file is hashed, so the stylesheet's name
 * and every chunk that preloads it stay in step. Classes inside `:not()`, `:is()`, `:where()` or
 * `:has()` don't count, so those selectors stay. The build fails if an emitted chunk or page still
 * contains a class whose rules were dropped.
 */
function dropUnmatchableGraphicalRules(): Plugin {
  const dropped = new Set<string>();
  return {
    name: "edit-here-unmatchable-graphical-css",
    apply: "build",
    config() {
      const used = sourceUiTokens(import.meta.dirname);
      const prune: PostcssPlugin = {
        postcssPlugin: "edit-here-unmatchable-graphical-css",
        OnceExit(root) {
          root.walkRules((rule) => {
            const kept = rule.selectors.filter((selector) => {
              const missing = requiredUiClasses(selector).filter((name) => !used.has(name));
              for (const name of missing) dropped.add(name);
              return missing.length === 0;
            });
            if (kept.length === 0) rule.remove();
            else if (kept.length < rule.selectors.length) rule.selectors = kept;
          });
          for (let emptied = true; emptied;) {
            emptied = false;
            root.walkAtRules((atRule) => {
              if (atRule.nodes?.length !== 0) return;
              atRule.remove();
              emptied = true;
            });
          }
        },
      };
      return { css: { postcss: { plugins: [prune] } } };
    },
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        const text =
          output.type === "chunk"
            ? output.code
            : output.fileName.endsWith(".html") && typeof output.source === "string"
              ? output.source
              : "";
        const missed = text.match(/ui-[\w-]+/g)?.find((token) => dropped.has(token));
        if (missed !== undefined)
          this.error(`${output.fileName} uses ${missed}, whose CSS was dropped: write it in src`);
      }
    },
  };
}

/**
 * `motion/react` is a re-export of framer-motion, except that it binds `motion` and `m` to local
 * constants (`const motion = fm.motion`). Editors import `motion`, so that wrapper keeps the full
 * `motion` component (drag, layout projection, every animation feature) in whatever chunk Home
 * shares with them. Resolving `motion/react` straight to framer-motion's own ESM entry gives the
 * same exports with plain re-exports, so Home's `m` components load without the rest.
 */
const motionDir = path.dirname(require.resolve("motion/package.json"));
const framerMotionEntry = path.join(
  path.dirname(
    createRequire(path.join(motionDir, "package.json")).resolve("framer-motion/package.json"),
  ),
  "dist/es/index.mjs",
);

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    libheifLicenseNotice(),
    offlineServiceWorker(),
    dropUnmatchableGraphicalRules(),
  ],
  resolve: {
    alias: [{ find: /^motion\/react$/, replacement: framerMotionEntry }],
  },
  server: {
    host: true,
    port: 5173,
  },
  build: {
    target: "es2022",
    sourcemap: true,
    rolldownOptions: {
      treeshake: {
        // The vendored Graphical library builds every component family at module top level
        // (components/graphical/components/library/{primitives,consumer}.tsx). These helpers
        // only wrap their arguments, so families nothing renders (and their Base UI code) drop.
        manualPureFunctions: [
          "themeFamily",
          "themeStatics",
          "themePart",
          "themeContainer",
          "themeGlyph",
        ],
        // Its modules only define components (styles come from app.css), so a module whose
        // exports nothing uses is skipped even when it has top-level calls like createContext.
        moduleSideEffects: (id) => (id.includes("/src/components/graphical/") ? false : undefined),
      },
    },
  },
  worker: {
    format: "es",
  },
});
