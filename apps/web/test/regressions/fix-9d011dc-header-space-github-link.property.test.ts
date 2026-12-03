import type { LoadedMediaMeta } from "@edit-here/core";
import * as fc from "fast-check";
import { act, createElement, type ComponentProps, type ReactElement } from "react";
import { jsx } from "react/jsx-runtime";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ShellHeader as ShellHeaderComponent } from "../../src/components/ShellHeader";

const dom = await vi.hoisted(async () => {
  // happy-dom, set up from this package rather than by a `@vitest-environment` comment, which
  // resolves it from vitest's own install and so needs it in that commit's lockfile.
  const [{ GlobalWindow }, { populateGlobal }] = await Promise.all([
    import("happy-dom"),
    import("vitest/runtime"),
  ]);
  const window = new GlobalWindow({
    url: "http://localhost:3000",
    console: globalThis.console,
    settings: { disableErrorCapturing: true },
  });
  const globals = populateGlobal(globalThis, window, { bindFunctions: true });
  // Without WAAPI, Motion animates on its own frame loop; happy-dom's cancelled animations reject.
  const animate = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
  Reflect.deleteProperty(Element.prototype, "animate");
  const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  return {
    /** Closes the page and puts back the globals it replaced. */
    async close(): Promise<void> {
      if (animate !== undefined) Object.defineProperty(Element.prototype, "animate", animate);
      await window.happyDOM.close();
      for (const key of globals.keys) Reflect.deleteProperty(globalThis, key);
      for (const [key, descriptor] of globals.originals) {
        Object.defineProperty(globalThis, key, descriptor);
      }
      if (actEnvironment === undefined)
        Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      else Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", actEnvironment);
    },
  };
});

const noop = (): void => {};

/** The shell's header inside the providers `App` gives it, for an open file or Home (`null`). */
async function header(meta: LoadedMediaMeta | null): Promise<ReactElement> {
  const [{ domAnimation, LazyMotion }, { GraphicalProvider, theme, Tooltip }, { ShellHeader }] =
    await Promise.all([
      import("motion/react"),
      import("../../src/components/graphical/index"),
      import("../../src/components/ShellHeader"),
    ]);
  const props = {
    meta,
    actions: {},
    exporting: false,
    exportKind: null,
    onCancel: noop,
    copied: false,
    colorMode: "dark",
    platform: "other",
    onToggleColorMode: noop,
    onOpenFile: noop,
    onShowKeybinds: noop,
    onCloseFile: noop,
    onCopy: noop,
    onCopyFromMenu: noop,
    onExport: noop,
    onOpenGitHub: noop,
  } satisfies ComponentProps<typeof ShellHeaderComponent>;
  return createElement(
    LazyMotion,
    { features: domAnimation },
    jsx(GraphicalProvider, {
      document: theme,
      colorMode: "dark",
      children: createElement(Tooltip.Provider, { delay: 350 }, createElement(ShellHeader, props)),
    } satisfies ComponentProps<typeof GraphicalProvider>),
  );
}

const roots: Root[] = [];

/** Mounts a header once; the themed header is slow to render in happy-dom, so runs reuse it. */
async function mount(meta: LoadedMediaMeta | null): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const element = await header(meta);
  act(() => root.render(element));
  return container;
}

afterAll(async () => {
  for (const root of roots) act(() => root.unmount());
  await dom.close();
});

function githubLinks(container: HTMLElement): HTMLAnchorElement[] {
  return [...container.querySelectorAll<HTMLAnchorElement>('a[aria-label="View on GitHub"]')];
}

let home: HTMLElement;

beforeAll(async () => {
  home = await mount(null);
}, 60_000);

/** One key press: keydown then keyup on the focused element, as a keyboard sends them. */
const press = fc.record({
  key: fc.constantFrom(" ", "Enter", "a", "Tab", "ArrowDown", "Escape"),
  shiftKey: fc.boolean(),
  ctrlKey: fc.boolean(),
  altKey: fc.boolean(),
  metaKey: fc.boolean(),
  repeat: fc.boolean(),
});

describe("fix 9d011dc: Space never activates the header's GitHub link", () => {
  it("no Space press on the header's GitHub link clicks it", () => {
    fc.assert(
      fc.property(fc.array(press, { minLength: 1, maxLength: 6 }), (presses) => {
        const links = githubLinks(home);
        expect(links.length).toBeGreaterThan(0);
        let spaceClicks = 0;
        let spaceDown = false;
        const onClick = (event: MouseEvent): void => {
          event.preventDefault();
          if (spaceDown) spaceClicks += 1;
        };
        window.addEventListener("click", onClick, true);
        try {
          for (const link of links) {
            for (const { repeat, ...keys } of presses) {
              spaceDown = keys.key === " ";
              act(() => {
                link.dispatchEvent(
                  new KeyboardEvent("keydown", {
                    ...keys,
                    repeat,
                    bubbles: true,
                    cancelable: true,
                  }),
                );
                link.dispatchEvent(
                  new KeyboardEvent("keyup", { ...keys, bubbles: true, cancelable: true }),
                );
              });
              spaceDown = false;
            }
          }
        } finally {
          window.removeEventListener("click", onClick, true);
        }
        expect(spaceClicks).toBe(0);
      }),
      { numRuns: 40 },
    );
  }, 30_000);
});
