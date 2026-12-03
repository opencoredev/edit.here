import { describe, expect, it } from "vitest";
import { capturedPngAction } from "../src/lib/png-fallback";

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const running = () => new AbortController().signal;
const notYet = (): void => undefined;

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
    void action.run(running());
    void action.run(running());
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
    void action.run(running());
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
    void action.run(running());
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
      }).run(running());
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

  it("runs as a job: once cancelled, the PNG it was waiting for is neither saved nor reported", async () => {
    let finish: (png: Blob) => void = notYet;
    const saved: Blob[] = [];
    const failures: string[] = [];
    const action = capturedPngAction({
      png: new Promise<Blob>((resolve) => {
        finish = resolve;
      }),
      encodeAgain: null,
      save: (blob) => saved.push(blob),
      onFailed: () => failures.push("failed"),
    });
    const job = new AbortController();
    const done = action.run(job.signal);
    job.abort(new DOMException("The export was cancelled.", "AbortError"));
    await expect(done).resolves.toBeUndefined();
    finish(new Blob(["frame"]));
    await settle();
    expect(saved).toEqual([]);
    expect(failures).toEqual([]);
  });

  it("encodes again under the job's signal, and drops that encode once cancelled", async () => {
    const signals: AbortSignal[] = [];
    let finish: (png: Blob) => void = notYet;
    const saved: Blob[] = [];
    const failures: string[] = [];
    const action = capturedPngAction({
      png: Promise.reject(new Error("The export worker stopped.")),
      encodeAgain: (signal) => {
        signals.push(signal);
        return new Promise<Blob>((resolve) => {
          finish = resolve;
        });
      },
      save: (blob) => saved.push(blob),
      onFailed: () => failures.push("failed"),
    });
    const job = new AbortController();
    const done = action.run(job.signal);
    await settle();
    expect(signals).toEqual([job.signal]);
    job.abort(new DOMException("The export was cancelled.", "AbortError"));
    await done;
    finish(new Blob(["same edits, encoded again"]));
    await settle();
    expect(saved).toEqual([]);
    expect(failures).toEqual([]);
  });

  it("saves nothing when cancelled just as the PNG arrives", async () => {
    const png = Promise.resolve(new Blob(["frame"]));
    const saved: Blob[] = [];
    const action = capturedPngAction({
      png,
      encodeAgain: null,
      save: (blob) => saved.push(blob),
      onFailed: () => saved.push(new Blob(["failed"])),
    });
    const job = new AbortController();
    const done = action.run(job.signal);
    void png.then(() => job.abort(new DOMException("The export was cancelled.", "AbortError")));
    await done;
    await settle();
    expect(saved).toEqual([]);
  });
});
