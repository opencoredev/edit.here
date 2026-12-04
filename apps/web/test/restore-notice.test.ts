import { describe, expect, it } from "vitest";
import { restoreNotice } from "../src/editors/restore-notice";

const restored = (lost: number, lostRedactions: number | "unknown") => ({
  state: null,
  lost,
  lostRedactions,
});

describe("restoreNotice", () => {
  it("says nothing when every edit came back", () => {
    expect(restoreNotice(restored(0, 0))).toBeNull();
  });

  it("counts other lost edits without asking for a check", () => {
    expect(restoreNotice(restored(1, 0))).toEqual({
      message: "One edit in this project couldn't be restored.",
      redactionsLost: false,
    });
    expect(restoreNotice(restored(3, 0))).toEqual({
      message: "3 edits in this project couldn't be restored.",
      redactionsLost: false,
    });
  });

  it("names lost redactions and asks for a check before exporting", () => {
    expect(restoreNotice(restored(1, 1))).toEqual({
      message:
        "One redaction in this project couldn't be restored. Check the image before exporting.",
      redactionsLost: true,
    });
    expect(restoreNotice(restored(2, 2))?.message).toBe(
      "2 redactions in this project couldn't be restored. Check the image before exporting.",
    );
  });

  it("names lost redactions alongside other lost edits", () => {
    expect(restoreNotice(restored(2, 1))?.message).toBe(
      "One redaction and one other edit in this project couldn't be restored. Check the image before exporting.",
    );
    expect(restoreNotice(restored(5, 2))?.message).toBe(
      "2 redactions and 3 other edits in this project couldn't be restored. Check the image before exporting.",
    );
  });

  it("says redactions are missing without a count when their list didn't read", () => {
    expect(restoreNotice(restored(1, "unknown"))).toEqual({
      message: "Redactions in this project couldn't be restored. Check the image before exporting.",
      redactionsLost: true,
    });
    expect(restoreNotice(restored(3, "unknown"))?.message).toBe(
      "Redactions and 2 other edits in this project couldn't be restored. Check the image before exporting.",
    );
  });

  it("says the edits are gone when none could be read", () => {
    expect(restoreNotice(null)).toEqual({
      message: "This project's edits couldn't be restored, so it opened without them.",
      redactionsLost: false,
    });
  });
});
