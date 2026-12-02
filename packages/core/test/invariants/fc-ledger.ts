import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { installGlobalPlugin, type RunDetails } from "fast-check";
import { beforeEach, type RunnerTestCase } from "vitest";

/**
 * Records every fast-check run of the invariant suite for invariant-score.mjs. Each run appends
 * one JSON line (test file, full test name, whether it failed, how many runs passed, how many
 * pinned examples it had, the run index of a failure, and the error's name) to a file in
 * FC_LEDGER_DIR. Without that variable nothing is installed, so plain test runs are unchanged.
 */
const dir = process.env.FC_LEDGER_DIR;

if (dir !== undefined) {
  let current: RunnerTestCase | undefined;
  beforeEach((context) => {
    current = context.task;
  });
  const file = join(dir, `${process.pid}-${Math.random().toString(36).slice(2)}.jsonl`);
  installGlobalPlugin(() => ({
    onAllRunsComplete: (details: RunDetails<unknown>) => {
      if (current === undefined) return;
      const titles: string[] = [];
      for (let suite = current.suite; suite !== undefined; suite = suite.suite)
        titles.unshift(suite.name);
      const error = details.errorInstance;
      appendFileSync(
        file,
        `${JSON.stringify({
          file: current.file.filepath,
          name: [...titles, current.name].join(" "),
          failed: details.failed,
          interrupted: details.interrupted,
          numRuns: details.numRuns,
          numSkips: details.numSkips,
          examples: details.runConfiguration.examples?.length ?? 0,
          error:
            error instanceof Error
              ? error.name
              : error === null || error === undefined
                ? null
                : typeof error,
        })}\n`,
      );
    },
  }));
}
