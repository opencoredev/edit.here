import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { parse } from "postcss";
import { defineConfig, type Plugin } from "vite";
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

/** The `ui-*` classes an element needs to match: those outside attribute selectors and `:not()`-style arguments. */
function requiredUiClasses(selector: string): string[] {
  let rest = selector.replace(/\[[^\]]*\]/g, "");
  for (let previous = ""; previous !== rest;) {
    previous = rest;
    rest = rest.replace(/:[\w-]+\([^()]*\)/g, "");
  }
  return [...rest.matchAll(/\.(ui-[\w-]+)/g)].map((match) => match[1] ?? "");
}

/**
 * Graphical's styles.css styles every component in its catalog. After bundling, this drops each
 * selector that needs a `ui-*` class no emitted chunk or page contains, so it could never match,
 * and renames the stylesheet by its new content. Classes inside `:not()`, `:is()`, `:where()` or
 * `:has()` don't count, so those selectors stay.
 */
function dropUnmatchableGraphicalRules(): Plugin {
  const renamed: string[] = [];
  return {
    name: "edit-here-unmatchable-graphical-css",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      renamed.length = 0;
      const outputs = Object.values(bundle);
      const markup = outputs
        .map((output) =>
          output.type === "chunk"
            ? output.code
            : output.fileName.endsWith(".html") && typeof output.source === "string"
              ? output.source
              : "",
        )
        .join("\n");
      const used = new Set(markup.match(/ui-[\w-]+/g));
      for (const output of outputs) {
        if (output.type !== "asset" || !output.fileName.endsWith(".css")) continue;
        if (typeof output.source !== "string") continue;
        const root = parse(output.source);
        root.walkRules((rule) => {
          const kept = rule.selectors.filter((selector) =>
            requiredUiClasses(selector).every((name) => used.has(name)),
          );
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
        const source = root.toString();
        if (source === output.source) continue;
        const hash = createHash("sha256").update(source).digest("base64url").slice(0, 8);
        const fileName = output.fileName.replace(/-[\w-]{8}\.css$/, `-${hash}.css`);
        if (fileName === output.fileName)
          this.error(`Unexpected stylesheet name ${output.fileName}`);
        for (const other of outputs) {
          if (other.type === "chunk" && other.code.includes(output.fileName))
            this.error(`${other.fileName} names ${output.fileName}, so its hash would go stale`);
          if (other.type === "asset" && typeof other.source === "string")
            other.source = other.source.replaceAll(output.fileName, fileName);
        }
        for (const other of outputs) {
          const importedCss = other.type === "chunk" ? other.viteMetadata?.importedCss : undefined;
          if (importedCss?.delete(output.fileName) === true) importedCss.add(fileName);
        }
        renamed.push(output.fileName);
        delete bundle[output.fileName];
        this.emitFile({ type: "asset", fileName, source });
      }
    },
    // Vite writes each lazy chunk's CSS preload list after this plugin's generateBundle, from
    // viteMetadata.importedCss, so check the written chunks name only the renamed stylesheets.
    writeBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk") continue;
        const stale = renamed.find((name) => output.code.includes(name));
        if (stale !== undefined) this.error(`${output.fileName} still names ${stale}`);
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
  plugins: [react(), tailwindcss(), offlineServiceWorker(), dropUnmatchableGraphicalRules()],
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
