import { describe, expect, it } from "vitest";
import { capturedPngAction } from "../src/lib/png-fallback";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("Download PNG after a copy the clipboard did not take", () => {
  it("saves the PNG the copy captured, not a fresh read of what is on screen now", async () => {
    const captured = new Blob(["frame at copy time"]);
    const later = new Blob(["frame after playback moved on"]);
    const saved: Blob[] = [];
    const action = capturedPngAction({
      png: Promise.resolve(captured),
      encodeAgain: () => Promise.resolve(later),
      save: (blob) => saved.push(blob),
      onFailed: () => saved.push(new Blob(["failed"])),
    });
    expect(action.label).toBe("Download PNG");
    action.run();
    action.run();
    await settle();
    expect(saved).toEqual([captured, captured]);
  });

  it("encodes the captured picture again when the first encode failed", async () => {
    const again = new Blob(["same edits, encoded again"]);
    const saved: Blob[] = [];
    const failures: string[] = [];
    const action = capturedPngAction({
      png: Promise.reject(new Error("The export worker stopped.")),
      encodeAgain: () => Promise.resolve(again),
      save: (blob) => saved.push(blob),
      onFailed: () => failures.push("failed"),
    });
    action.run();
    await settle();
    expect(saved).toEqual([again]);
    expect(failures).toEqual([]);
  });

  it("reports instead of saving another picture when the capture can't be encoded again", async () => {
    const saved: Blob[] = [];
    const failures: string[] = [];
    const action = capturedPngAction({
      png: Promise.reject(new Error("PNG encoding failed.")),
      encodeAgain: null,
      save: (blob) => saved.push(blob),
      onFailed: () => failures.push("failed"),
    });
    action.run();
    await settle();
    expect(saved).toEqual([]);
    expect(failures).toEqual(["failed"]);
  });

  it("reports when saving the PNG throws, without an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    const failures: string[] = [];
    process.on("unhandledRejection", record);
    try {
      capturedPngAction({
        png: Promise.resolve(new Blob(["frame"])),
        encodeAgain: null,
        save: () => {
          throw new Error("Downloads are blocked.");
        },
        onFailed: () => failures.push("failed"),
      }).run();
      await settle();
      await settle();
    } finally {
      process.off("unhandledRejection", record);
    }
    expect(failures).toEqual(["failed"]);
    expect(unhandled).toEqual([]);
  });

  it("leaves no unhandled rejection when the PNG fails and nobody downloads it", async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      capturedPngAction({
        png: Promise.reject(new Error("PNG encoding failed.")),
        encodeAgain: null,
        save: () => undefined,
        onFailed: () => undefined,
      });
      await settle();
      await settle();
    } finally {
      process.off("unhandledRejection", record);
    }
    expect(unhandled).toEqual([]);
  });
});
