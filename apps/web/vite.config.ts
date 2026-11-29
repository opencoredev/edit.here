import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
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
            builtAt: Date.now(),
          }),
        });
      },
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
  plugins: [react(), tailwindcss(), offlineServiceWorker()],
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
        manualPureFunctions: ["themeFamily", "themeStatics", "themePart", "themeContainer"],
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
