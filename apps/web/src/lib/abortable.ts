/**
 * Cancelling a job whose browser work can't be stopped midway (a canvas encode, a bitmap copy, a
 * file read): the job hands control back the moment it is cancelled, and whatever the browser
 * still finishes is dropped.
 */

/**
 * Settles like `work`, unless `signal` aborts first: then it rejects with the signal's reason at
 * once, and a result that still arrives goes to `discard` (close a bitmap, say) instead.
 */
export function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
  discard?: (late: T) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) discard?.(value);
        else resolve(value);
      },
      (cause: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(cause);
      },
    );
  });
}

/**
 * Passes `work`'s result on (to the clipboard, say) unless `signal` aborted first, calling
 * `onHandOff` as it goes: from then on nothing can take the result back, so the job can no
 * longer be cancelled.
 */
export function handOffUnlessAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
  onHandOff: () => void,
): Promise<T> {
  const handed = untilAborted(work, signal).then((value) => {
    signal.throwIfAborted();
    onHandOff();
    return value;
  });
  // The clipboard may refuse before it reads the PNG; its own rejection reports that.
  handed.catch(() => undefined);
  return handed;
}
