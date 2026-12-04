import { describe, expect, it } from "vitest";
import { heifSizeFits, MAX_HEIF_PIXELS, SAFE_CANVAS_PIXELS } from "../src/index";

describe("HEIF decode limits", () => {
  it("opens phone photos up to 48 MP", () => {
    expect(heifSizeFits({ width: 4032, height: 3024 })).toBe(true);
    expect(heifSizeFits({ width: 5712, height: 4284 })).toBe(true);
    expect(heifSizeFits({ width: 8064, height: 6048 })).toBe(true);
    expect(heifSizeFits({ width: 8192, height: 8192 })).toBe(true);
  });

  it("refuses a declared picture over the pixel budget or with no area", () => {
    expect(MAX_HEIF_PIXELS).toBe(4 * SAFE_CANVAS_PIXELS);
    expect(heifSizeFits({ width: 8193, height: 8192 })).toBe(false);
    expect(heifSizeFits({ width: 65_535, height: 65_535 })).toBe(false);
    expect(heifSizeFits({ width: 1, height: MAX_HEIF_PIXELS + 1 })).toBe(false);
    expect(heifSizeFits({ width: 0, height: 4032 })).toBe(false);
  });
});
