# edit.here

Browser-only editor for images (crop, redact, frame) and videos (trim, crop). Files never leave the device.

For UI work, follow GUI.md and use the current theme with graphical-ui. Follow the workflow guidance in GUI.md for imports, editor changes, conversion, or audits.

## Architecture (Rat Stack)

pnpm workspace + Turborepo, strict TypeScript everywhere (`tsconfig.base.json`).

| Path            | Package            | Role                                                                                                                                                    |
| --------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core` | `@edit-here/core`  | Pure domain: types, Effect tagged errors, file detection (Effect), immutable document operations, keybind catalog, XState v6 workspace machine. No DOM. |
| `apps/web`      | `@edit-here/web`   | Vite + React 19 + Tailwind v4 shell on the Graphical UI Alloy theme. Editors live in `src/editors/{image,video}`.                                       |
| `apps/infra`    | `@edit-here/infra` | Alchemy v2 stack: `apps/web/dist` as an assets-only Cloudflare Worker on the `PUBLIC_APP_URL` host.                                                     |

Commands from the root: `pnpm dev`, `pnpm build`, `pnpm typecheck`, `pnpm test`, `pnpm lint`, `pnpm format`, `pnpm check`, `pnpm env:check`. The lefthook pre-commit hook runs `pnpm check && pnpm test`.

## Rules for this repo

- Domain logic goes in `packages/core` as pure functions with tests in `packages/core/test`. Functions that create entities take the new id as an argument.
- Web code that can run without a DOM (the IndexedDB store) is tested in `apps/web/test` with Vitest; `test/idb-harness.ts` gives each test a fresh `fake-indexeddb`, separate tabs and a simulated quota. Keep such modules free of imports that run browser code on load.
- The shell owns the session: the `editorMachine` (idle → detecting → editing ⇄ exporting, error) holds the open file's metadata, toasts and the shortcut sheet. Editors talk to the shell only through `EditorCommonProps` (`apps/web/src/editors/types.ts`).
- Editors lay out inside `EditorFrame` (`apps/web/src/components/EditorFrame.tsx`): the file fills the window, one floating tool bar sits at the top center, and the active tool's options show in a row beneath it. On phones (`< 640px`) both move to a bottom thumb-zone dock: options pill above a tool rail of labeled tiles (give each tool `HintButton` a one-word `mobileLabel`). Keep stage content clear of it with `pt-[var(--dock-top)]` and `pb-[var(--dock-bottom)]`.
- Editors register header actions with `onRegisterActions`; `exportFormats` puts the format menu on the Export button. `exportFile` may return a promise; the shell shows progress and the result toast, so editors throw on failure and do not toast success themselves. `appendFiles` makes the drop overlay offer "Add to canvas".
- Keyboard: the shell handles `global.*` actions; each editor listens for its own scope with `matchKeybind(event, "<kind>")` and skips events from text fields (`isEditableTarget`). Add shortcuts to `KEYBIND_CATALOG` so the `?` sheet lists them.
- Exports carry none of the source file's metadata (tags, track names, EXIF, XMP, GPS, ICC text). Media libraries copy it by default (mediabunny's `Conversion` copies tags and track names), so after touching an export path run `pnpm --filter @edit-here/web bench:metadata` (Chromium required) and keep it at `LEAKS 0`.
- Create object URLs with `useObjectUrl` (`apps/web/src/lib/use-object-url.ts`), not `useMemo`; StrictMode would revoke a memoized URL.
- Editors are lazy-loaded chunks. Import heavy libraries (mediabunny, @zriz/react) inside the editor, not in the shell.
- The shell loads with the app: the workspace machine, the header and its menus, the shortcut sheet and the star prompt, and every Motion `m` component gets its features synchronously (`LazyMotion features={domAnimation}` in `App.tsx`). Nothing a visitor can press, see or type into waits on a chunk; deferring shell pieces broke input order, focus and keyboard isolation in review, so keep bundle savings to tree-shaking (the Graphical family split) and the editor and worker chunks. Analytics timing must not depend on a chunk (see `StarPromptHost`).

## Graphical UI

- Theme source: `apps/web/src/components/graphical/` (import from its `index.ts`). `theme.ts` keeps its captured identity (`theme.name: "Forma"`, `name: "edit.here"`); do not edit it by hand.
- The vendored files carry type-only patches so they compile under `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` (non-null assertions on index reads, `| undefined` on optional props, one `MotionStyle` cast in `tabs.tsx`). Runtime behavior is unchanged. A Graphical package update will drop these patches; re-apply them and run `pnpm typecheck`.
- They also carry bundle-size patches: Button, Tooltip, Menu and Dialog live in `family-*.tsx` files, `primitives.tsx`/`consumer.tsx` build component families through `themeFamily`/`themeStatics` (marked pure in `vite.config.ts` so unused families drop out of Home), `button-content.tsx` uses Motion's `m.span` under the app's `LazyMotion`, the Menu, Dialog and Tooltip families pass through only the unthemed Base UI parts the app renders (add a part there before using it), and each `control-icons.tsx` glyph carries its own Lucide component and semantic names through `themeGlyph` (also marked pure), so `ThemedIcon`'s full icon map and `icon-semantics.ts` stay out of Home. `lib/base-ui-catalog.ts` keeps only the `CATALOG` entries of the catalog components the app renders (dialog, menu, popover, progress, slider, toggle, toggle-group, tooltip); rendering another one throws until its entry is copied back from Graphical. `previewCssVariables` in `lib/theme-model.ts` writes the color variables straight from `resolveColor` rather than through the color picker's `colorOptions`, so the picker's labels stay out of Home. A Graphical update drops these too; re-apply them and check `bundle.initial` size.
- `styles.css` stays as vendored, but the build (`dropUnmatchableGraphicalRules` in `vite.config.ts`) drops its selectors that need a `ui-*` class that no `.ts`/`.tsx` file under `src` and no `index.html` writes. It runs as a PostCSS pass before hashing, and the build fails if an emitted chunk still contains a dropped class. Write `ui-*` class names as whole string literals, never assembled from parts, or their rules disappear.
- Tailwind tokens in `apps/web/src/styles/app.css` alias the theme's CSS variables (`bg-canvas`, `text-ink-muted`, `bg-n3`, `text-brand`, ...). Use them instead of literal colors. Tailwind scans only `.tsx` files outside the vendored Graphical folder (the `@source not` lines in `app.css`), so class names belong in `.tsx`.
- Fonts are self-hosted in `apps/web/public/fonts` (Inter registered as `"Sidebar Inter"`, JetBrains Mono for keycaps and timecodes). JetBrains Mono is split by `unicode-range` into a `-primary` (Latin, loaded on Home) and a `-rest` file (loaded at idle); Inter stays one file because canvas text and exports must render exactly as before (a split face changes kerning and mark placement across the two files). The image export worker loads Inter itself: keep `TEXT_FONT_FACES` in `editors/image/export-protocol.ts` in step with `app.css`. App icons are Hugeicons (`@hugeicons/core-free-icons`) through `apps/web/src/components/Icon.tsx`; size them with a `size-*` class. `lucide-react` stays only for the vendored Graphical components.
