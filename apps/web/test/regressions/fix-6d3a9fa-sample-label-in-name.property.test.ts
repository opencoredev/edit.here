import type { MediaKind } from "@edit-here/core";
import * as fc from "fast-check";
import { act, createElement, type ComponentProps, type ReactElement } from "react";
import { jsx } from "react/jsx-runtime";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DropzoneHome as DropzoneHomeComponent } from "../../src/components/DropzoneHome";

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

type HomeState = {
  readonly opening: boolean;
  readonly dragging: boolean;
  readonly loadingSample: MediaKind | null;
  readonly error: string | null;
};

/** Home inside the providers `App` gives it. */
async function home(state: HomeState): Promise<ReactElement> {
  const [{ domAnimation, LazyMotion }, { GraphicalProvider, theme }, { DropzoneHome }] =
    await Promise.all([
      import("motion/react"),
      import("../../src/components/graphical/index"),
      import("../../src/components/DropzoneHome"),
    ]);
  const props = {
    ...state,
    platform: "other",
    recents: [],
    onChooseFile: noop,
    onSample: noop,
    onOpenRecent: noop,
    onDeleteRecent: noop,
    onClearRecents: noop,
    onDismissError: noop,
    onRemoveFailed: null,
  } satisfies ComponentProps<typeof DropzoneHomeComponent>;
  return createElement(
    LazyMotion,
    { features: domAnimation },
    jsx(GraphicalProvider, {
      document: theme,
      colorMode: "dark",
      children: createElement(DropzoneHome, props),
    } satisfies ComponentProps<typeof GraphicalProvider>),
  );
}

const hidden = (node: Node, root: Element, visually: boolean): boolean => {
  for (
    let el = node.parentElement;
    el !== null && el !== root.parentElement;
    el = el.parentElement
  ) {
    if (el.getAttribute("aria-hidden") === "true") return true;
    if (visually && el.classList.contains("sr-only")) return true;
  }
  return false;
};

/** Text runs under `root`, skipping `aria-hidden` content, and visually hidden text when asked. */
function textRuns(root: Element, visually: boolean): string[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const runs: string[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.textContent?.trim() ?? "";
    if (text !== "" && !hidden(node, root, visually)) runs.push(text);
  }
  return runs;
}

const normalize = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase();

/** The accessible name of a button: its `aria-label`, else its content's text. */
const accessibleName = (button: Element): string =>
  normalize(button.getAttribute("aria-label") ?? textRuns(button, false).join(" "));

/** What a sighted user reads on the button. */
const visibleLabel = (button: Element): string => normalize(textRuns(button, true).join(" "));

const sampleButtons = (): Element[] =>
  [...container.querySelectorAll("button")].filter((button) =>
    button.closest("li")?.parentElement?.previousElementSibling?.textContent?.includes("sample"),
  );

let container: HTMLElement;
let root: Root;

beforeAll(async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
}, 30_000);

afterAll(async () => {
  act(() => root.unmount());
  await dom.close();
});

const homeState: fc.Arbitrary<HomeState> = fc.record({
  opening: fc.boolean(),
  dragging: fc.boolean(),
  loadingSample: fc.constantFrom<MediaKind | null>(null, "image", "video"),
  error: fc.option(fc.string({ minLength: 1, maxLength: 30 }), { nil: null }),
});

describe("fix 6d3a9fa: each sample button's name contains its visible label (WCAG 2.5.3)", () => {
  it("names every sample button with the words it shows, in whatever state Home is in", async () => {
    await fc.assert(
      fc.asyncProperty(homeState, async (state) => {
        const element = await home(state);
        act(() => root.render(element));
        const buttons = sampleButtons();
        expect(buttons.length).toBeGreaterThan(0);
        for (const button of buttons) {
          const label = visibleLabel(button);
          expect(label).not.toBe("");
          expect(accessibleName(button)).toContain(label);
        }
      }),
      { numRuns: 12 },
    );
  }, 30_000);
});
