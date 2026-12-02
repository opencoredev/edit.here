import * as fc from "fast-check";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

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

type Placement = "home" | "image" | "video";

const noop = (): void => {};

/**
 * The star prompt, shown, at `placement`. Earlier versions take `active` and `kind` (`null` on
 * Home) and later ones `visible` and `placement`; each reads its own pair and ignores the other.
 */
async function prompt(placement: Placement): Promise<ReactElement> {
  const [{ domAnimation, LazyMotion }, { StarPrompt }] = await Promise.all([
    import("motion/react"),
    import("../../src/components/StarPrompt"),
  ]);
  const props = {
    active: true,
    kind: placement === "home" ? null : placement,
    visible: true,
    placement,
    onStar: noop,
    onDismiss: noop,
  };
  return createElement(LazyMotion, { features: domAnimation }, createElement(StarPrompt, props));
}

const prompts = (): Element[] =>
  [...container.querySelectorAll("a")].filter((link) => link.textContent === "Star on GitHub");

let container: HTMLElement;
let root: Root;

beforeAll(async () => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const first = await prompt("home");
  act(() => root.render(first));
  // Earlier versions wait a moment after the page settles before showing the pill.
  await vi.waitFor(
    () => {
      if (prompts().length !== 1) throw new Error("the prompt has not appeared");
    },
    { timeout: 5_000, interval: 20 },
  );
}, 30_000);

afterAll(async () => {
  act(() => root.unmount());
  await dom.close();
});

describe("fix cbb79c4: moving the star prompt between Home and an editor never stacks two", () => {
  it("shows exactly one prompt after every change of placement", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom<Placement>("home", "image", "video"), {
          minLength: 1,
          maxLength: 8,
        }),
        async (placements) => {
          // Each run starts from one settled prompt on Home, whatever the last run left behind.
          const start = await prompt("home");
          act(() => root.render(start));
          await vi.waitFor(() => expect(prompts()).toHaveLength(1), {
            timeout: 5_000,
            interval: 10,
          });
          for (const placement of placements) {
            const element = await prompt(placement);
            act(() => root.render(element));
            expect(prompts()).toHaveLength(1);
          }
        },
      ),
      { numRuns: 50 },
    );
  }, 30_000);
});
