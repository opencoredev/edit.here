import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import {
  installGlobalPlugin,
  stringify,
  type IRawProperty,
  type PluginInstance,
  type RunDetails,
} from "fast-check";
import { afterEach, beforeEach, type RunnerTestCase } from "vitest";

/**
 * Records the invariant suite's fast-check runs for invariant-score.mjs, one JSON line each in a
 * file under FC_LEDGER_DIR. Without that variable nothing is installed, so plain test runs are
 * unchanged.
 *
 * A "run" line holds the test, the run's details, the outcome of every case fast-check tried before
 * its first failure ("p" passed, "s" skipped by a precondition, "f" failed), the name of the first
 * failure's own error (before shrinking), and a pin for each `examples` entry: the first 12 hex
 * digits of the sha256 of `fc.stringify(example)`, which INVARIANTS.md cites as `pin:<hash>`.
 * A "test" line, written after the test body and before vitest flips an it.fails result, holds
 * whether the test is it.fails and the messages of the errors it threw.
 */
const dir = process.env.FC_LEDGER_DIR;

type Outcome = "p" | "s" | "f";

function pinOf(example: unknown): string {
  return createHash("sha256").update(stringify(example)).digest("hex").slice(0, 12);
}

function outcomeOf(result: unknown): { outcome: Outcome; error: unknown } {
  if (result === null || result === undefined) return { outcome: "p", error: null };
  if (typeof result === "object" && "error" in result) return { outcome: "f", error: result.error };
  return { outcome: "s", error: null };
}

function errorName(error: unknown): string | null {
  if (error instanceof Error) return error.name;
  return error === null || error === undefined ? null : typeof error;
}

function nameOf(task: RunnerTestCase): string {
  const titles: string[] = [];
  for (let suite = task.suite; suite !== undefined; suite = suite.suite) titles.unshift(suite.name);
  return [...titles, task.name].join(" ");
}

if (dir !== undefined) {
  let current: RunnerTestCase | undefined;
  const file = join(dir, `${process.pid}-${Math.random().toString(36).slice(2)}.jsonl`);
  const write = (line: object): void => {
    appendFileSync(file, `${JSON.stringify(line)}\n`);
  };
  beforeEach((context) => {
    current = context.task;
  });
  afterEach((context) => {
    const task = context.task;
    write({
      kind: "test",
      file: task.file.filepath,
      name: nameOf(task),
      fails: task.fails === true,
      errors: (task.result?.errors ?? []).map((error) => String(error.message ?? "")),
    });
    current = undefined;
  });
  installGlobalPlugin(<Ts>(): PluginInstance<Ts> => {
    const outcomes: Outcome[] = [];
    let firstError: string | null = null;
    const note = (result: unknown): void => {
      if (outcomes.includes("f")) return;
      const { outcome, error } = outcomeOf(result);
      outcomes.push(outcome);
      if (outcome === "f") firstError = errorName(error);
    };
    return {
      decorateRun:
        (run: IRawProperty<Ts>["run"]): IRawProperty<Ts>["run"] =>
        (value) => {
          const result = run(value);
          if (result instanceof Promise) {
            return result.then((settled) => {
              note(settled);
              return settled;
            });
          }
          note(result);
          return result;
        },
      onAllRunsComplete: (details: RunDetails<Ts>) => {
        if (current === undefined) return;
        write({
          kind: "run",
          file: current.file.filepath,
          name: nameOf(current),
          failed: details.failed,
          interrupted: details.interrupted,
          seed: details.seed,
          path: details.counterexamplePath,
          pins: (details.runConfiguration.examples ?? []).map(pinOf),
          shown: (details.runConfiguration.examples ?? []).map((example) =>
            stringify(example).slice(0, 160),
          ),
          outcomes: outcomes.join(""),
          firstError,
        });
      },
    };
  });
}
