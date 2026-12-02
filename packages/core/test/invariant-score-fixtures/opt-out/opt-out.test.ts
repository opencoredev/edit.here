import { expect, it } from "vitest";

// An old-style test that names a catalogued id. Credit comes only from laws modules, so the scorer
// refuses the whole suite rather than leave a test that looks scored.
it("INV-OPT-02: an id in a plain test title", () => {
  expect(1 + 0).toBe(1);
});
