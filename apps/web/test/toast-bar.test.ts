import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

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
  const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  return {
    /** Closes the page and puts back the globals it replaced. */
    async close(): Promise<void> {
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

afterAll(async () => {
  await dom.close();
});

/** The z-index the vendored Graphical styles give a rule, such as `.ui-positioner`. */
function graphicalZIndex(selector: string): number {
  const css = readFileSync(
    new URL("../src/components/graphical/styles.css", import.meta.url),
    "utf8",
  );
  const rule = new RegExp(`^${selector.replace(".", "\\.")} \\{([^}]*)\\}`, "m").exec(css);
  const z = rule === null ? null : /z-index:\s*(\d+)/.exec(rule[1] ?? "");
  if (z === null || z[1] === undefined) throw new Error(`${selector} sets no z-index`);
  return Number(z[1]);
}

describe("ToastBar", () => {
  it("sits under open menus, popovers and tooltips", async () => {
    const { ToastBar } = await import("../src/components/ToastBar");
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    act(() =>
      root.render(createElement(ToastBar, { held: null, toast: null, onDismiss: () => {} })),
    );
    const bar = container.querySelector("[aria-live]");
    const z = /(?:^|\s)z-(\d+)(?:\s|$)/.exec(bar?.className ?? "");
    act(() => root.unmount());
    expect(z?.[1]).toBeDefined();
    expect(Number(z?.[1])).toBeLessThan(graphicalZIndex(".ui-positioner"));
  });
});

type Toast = { id: number; message: string; tone: "info" | "success" | "error" };
const WARNING: Toast = {
  id: 1,
  message: "One redaction in this project couldn't be restored. Check the image before exporting.",
  tone: "error",
};
const COPY: Toast = { id: 2, message: "Copy needs clipboard access.", tone: "info" };

/** Sets the window height and the root font size, as a short phone or enlarged text would. */
function setViewport({ height, rootFontPx }: { height: number; rootFontPx: number }): void {
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
  document.documentElement.style.fontSize = `${rootFontPx}px`;
  window.dispatchEvent(new Event("resize"));
}

async function renderBar(props: { held: Toast | null; toast: Toast | null }) {
  const { ToastBar } = await import("../src/components/ToastBar");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const render = (next: { held: Toast | null; toast: Toast | null }) =>
    act(() => root.render(createElement(ToastBar, { ...next, onDismiss: () => {} })));
  render(props);
  return {
    container,
    render,
    cards: () =>
      [...container.querySelectorAll("[role=alert], [role=status]")]
        .filter((el) => !el.hasAttribute("hidden"))
        .map((el) => el.textContent),
    chip: () => container.querySelector<HTMLButtonElement>("button[aria-expanded]"),
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

describe("ToastBar on short screens", () => {
  afterEach(() => setViewport({ height: 800, rootFontPx: 16 }));

  it("shows every toast when the stack fits", async () => {
    setViewport({ height: 568, rootFontPx: 16 });
    const bar = await renderBar({ held: WARNING, toast: COPY });
    expect(bar.cards()).toEqual([WARNING.message, COPY.message]);
    expect(bar.chip()).toBeNull();
    bar.unmount();
  });

  it("shows only the newest toast and a chip naming the waiting warning", async () => {
    setViewport({ height: 270, rootFontPx: 16 });
    const bar = await renderBar({ held: WARNING, toast: COPY });
    expect(bar.cards()).toEqual([COPY.message]);
    const chip = bar.chip();
    expect(chip?.getAttribute("aria-expanded")).toBe("false");
    expect(chip?.textContent).toContain("1 more");
    expect(chip?.textContent).toContain(WARNING.message);
    act(() => chip?.click());
    expect(bar.cards()).toEqual([WARNING.message, COPY.message]);
    expect(bar.chip()?.getAttribute("aria-expanded")).toBe("true");
    act(() => bar.chip()?.click());
    expect(bar.cards()).toEqual([COPY.message]);
    bar.unmount();
  });

  it("keeps the newest toast in view when the warning is the newer one", async () => {
    setViewport({ height: 320, rootFontPx: 16 });
    const bar = await renderBar({ held: { ...WARNING, id: 3 }, toast: COPY });
    expect(bar.cards()).toEqual([WARNING.message]);
    expect(bar.chip()?.textContent).toContain(COPY.message);
    bar.unmount();
  });

  it("counts enlarged text: 568 px tall at a 20 px root font is short", async () => {
    setViewport({ height: 568, rootFontPx: 20 });
    const bar = await renderBar({ held: WARNING, toast: COPY });
    expect(bar.cards()).toEqual([COPY.message]);
    bar.unmount();
  });

  it("puts the chip before the toasts, so it stays in view and Tab reaches what it reveals", async () => {
    setViewport({ height: 270, rootFontPx: 16 });
    const bar = await renderBar({ held: WARNING, toast: COPY });
    const chip = bar.chip();
    const newest = [...bar.container.querySelectorAll("[role=alert], [role=status]")].find(
      (el) => !el.hasAttribute("hidden"),
    );
    expect(chip).not.toBeNull();
    expect(newest).toBeDefined();
    expect(chip?.compareDocumentPosition(newest as Node)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    bar.unmount();
  });

  it("keeps a short screen's stack inside the space above the dock, scrolling if it must", async () => {
    setViewport({ height: 270, rootFontPx: 16 });
    const bar = await renderBar({ held: WARNING, toast: COPY });
    const classes = bar.container.querySelector("[aria-live]")?.className ?? "";
    expect(classes).toContain("overflow-y-auto");
    expect(classes).toContain("var(--editor-dock-bottom,0px)");
    bar.unmount();
  });

  it("shows no chip for a single toast", async () => {
    setViewport({ height: 270, rootFontPx: 16 });
    const bar = await renderBar({ held: WARNING, toast: null });
    expect(bar.cards()).toEqual([WARNING.message]);
    expect(bar.chip()).toBeNull();
    bar.unmount();
  });

  it("collapses again when a new toast arrives", async () => {
    setViewport({ height: 270, rootFontPx: 16 });
    const bar = await renderBar({ held: WARNING, toast: COPY });
    act(() => bar.chip()?.click());
    expect(bar.cards()).toHaveLength(2);
    bar.render({ held: WARNING, toast: { ...COPY, id: 4, message: "Copied." } });
    expect(bar.cards()).toEqual(["Copied."]);
    expect(bar.chip()?.getAttribute("aria-expanded")).toBe("false");
    bar.unmount();
  });

  it("expands the stack when the window grows tall enough", async () => {
    setViewport({ height: 270, rootFontPx: 16 });
    const bar = await renderBar({ held: WARNING, toast: COPY });
    expect(bar.cards()).toHaveLength(1);
    act(() => setViewport({ height: 800, rootFontPx: 16 }));
    expect(bar.cards()).toHaveLength(2);
    bar.unmount();
  });
});
