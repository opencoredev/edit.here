import { describe, expect, it, vi } from "vitest";
import { handOffUnlessAborted, untilAborted } from "../src/lib/abortable";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (cause: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("untilAborted", () => {
  it("settles like the work when nothing aborts", async () => {
    const controller = new AbortController();
    await expect(untilAborted(Promise.resolve(3), controller.signal)).resolves.toBe(3);
    const failed = untilAborted(Promise.reject(new Error("encode")), controller.signal);
    await expect(failed).rejects.toThrow("encode");
  });

  it("rejects with the abort reason at once and discards a late result", async () => {
    const controller = new AbortController();
    const work = deferred<{ close: () => void }>();
    const discard = vi.fn<(late: { close: () => void }) => void>((late) => late.close());
    const pending = untilAborted(work.promise, controller.signal, discard);
    const reason = new DOMException("Cancelled", "AbortError");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    const late = { close: vi.fn<() => void>() };
    work.resolve(late);
    await work.promise;
    await Promise.resolve();
    expect(discard).toHaveBeenCalledWith(late);
    expect(late.close).toHaveBeenCalledOnce();
  });

  it("rejects right away on a signal that already aborted, and swallows the late failure", async () => {
    const controller = new AbortController();
    controller.abort();
    const work = deferred<number>();
    const pending = untilAborted(work.promise, controller.signal);
    await expect(pending).rejects.toBeInstanceOf(DOMException);
    work.reject(new Error("late"));
    await work.promise.catch(() => undefined);
  });
});

describe("handOffUnlessAborted", () => {
  it("hands the result off once it is ready", async () => {
    const controller = new AbortController();
    const onHandOff = vi.fn<() => void>();
    await expect(
      handOffUnlessAborted(Promise.resolve(5), controller.signal, onHandOff),
    ).resolves.toBe(5);
    expect(onHandOff).toHaveBeenCalledOnce();
  });

  it("never hands off after an abort", async () => {
    const controller = new AbortController();
    const work = deferred<number>();
    const onHandOff = vi.fn<() => void>();
    const pending = handOffUnlessAborted(work.promise, controller.signal, onHandOff);
    controller.abort(new DOMException("Cancelled", "AbortError"));
    work.resolve(1);
    await expect(pending).rejects.toBeInstanceOf(DOMException);
    expect(onHandOff).not.toHaveBeenCalled();
  });

  it("leaves no unhandled rejection when nobody reads the result", async () => {
    const unhandled = vi.fn<(reason: unknown) => void>();
    process.on("unhandledRejection", unhandled);
    try {
      handOffUnlessAborted(
        Promise.reject(new Error("encode")),
        new AbortController().signal,
        () => {},
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
