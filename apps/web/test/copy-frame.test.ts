import { describe, expect, it } from "vitest";
import { frameReadyToCopy } from "../src/editors/video/copy-frame";

const HAVE_METADATA = 1;
const HAVE_CURRENT_DATA = 2;

describe("copying a video frame", () => {
  it("waits for a decoded frame, not just the video's size", () => {
    expect(frameReadyToCopy({ videoWidth: 1920, readyState: HAVE_METADATA })).toBe(false);
    expect(frameReadyToCopy({ videoWidth: 1920, readyState: HAVE_CURRENT_DATA })).toBe(true);
  });

  it("refuses a video with no picture", () => {
    expect(frameReadyToCopy({ videoWidth: 0, readyState: HAVE_CURRENT_DATA })).toBe(false);
  });
});
