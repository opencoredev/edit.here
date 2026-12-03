import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, describe, expect, it, vi } from "vitest";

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
