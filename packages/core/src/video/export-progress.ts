/**
 * Export progress across attempts. An export can give up on a fast path (a packet copy, a smart
 * render) and start a slower one over; the bar keeps what it showed and the new attempt fills the
 * rest, so it never moves backward.
 */
export type StagedProgress = {
  /** Reports the running attempt's own fraction, 0 to 1. */
  readonly report: (fraction: number) => void;
  /** Starts the next attempt from where the bar is now. */
  readonly restart: () => void;
};

export function stagedProgress(show: (fraction: number) => void): StagedProgress {
  let shown = 0;
  let base = 0;
  return {
    report: (fraction) => {
      const next = base + (1 - base) * Math.min(1, Math.max(0, fraction));
      if (!(next > shown)) return;
      shown = next;
      show(next);
    },
    restart: () => {
      base = shown;
    },
  };
}
