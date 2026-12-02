import { createHash, randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import {
  installGlobalPlugin,
  readConfigureGlobal,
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
 * A "run" line names the test that was running when fast-check built the run, and says whether a
 * different test (or none) was running when it completed. It holds the run's options that change
 * what runs or what is reported, the outcome of every case fast-check tried before its first
 * failure ("p" passed, "s" skipped by a precondition, "f" failed), the name of that failure's error
 * (before shrinking), a pin for each of the first MAX_PINNED inputs the predicate received (the
 * first 12 hex digits of the sha256 of `fc.stringify(input)`, taken before the predicate runs) and
 * for each configured example, which INVARIANTS.md cites as `pin:<hash>`. Every error a failing
 * case throws is tagged with the run's token, so a test error can be traced to the run whose
 * predicate failed: fast-check's report carries the shrunk case's error as its `cause`.
 * A "test" line, written after the test body and before vitest flips an it.fails result, holds
 * whether the test is it.fails or concurrent, the options set through fc.configureGlobal, and the
 * name, message and cause token of each error the test threw.
 */
const dir = process.env.FC_LEDGER_DIR;
const TOKEN = "fcLedgerToken";
const MAX_PINNED = 16;

type Outcome = "p" | "s" | "f";

function pinOf(value: unknown): string {
  return createHash("sha256").update(stringify(value)).digest("hex").slice(0, 12);
}

function failureOf(result: unknown): { outcome: Outcome; error: unknown } {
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

function tokenOf(error: { cause?: unknown } | undefined): string | null {
  const cause = error?.cause;
  if (typeof cause !== "object" || cause === null || !(TOKEN in cause)) return null;
  const token = (cause as Record<string, unknown>)[TOKEN];
  return typeof token === "string" ? token : null;
}

if (dir !== undefined) {
  let current: RunnerTestCase | undefined;
  const file = join(dir, `${process.pid}-${randomUUID()}.jsonl`);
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
      concurrent: task.concurrent === true,
      globalConfig: Object.keys(readConfigureGlobal() ?? {}),
      errors: (task.result?.errors ?? []).map((error) => ({
        name: String(error.name ?? ""),
        message: String(error.message ?? ""),
        token: tokenOf(error),
      })),
    });
    current = undefined;
  });
  installGlobalPlugin(<Ts>(): PluginInstance<Ts> => {
    const owner = current;
    const token = randomUUID();
    const outcomes: Outcome[] = [];
    const inputs: string[] = [];
    let firstError: string | null = null;
    const note = (result: unknown): void => {
      const { outcome, error } = failureOf(result);
      if (
        outcome === "f" &&
        typeof error === "object" &&
        error !== null &&
        Object.isExtensible(error)
      )
        (error as Record<string, unknown>)[TOKEN] = token;
      if (outcomes.includes("f")) return;
      outcomes.push(outcome);
      if (outcome === "f") firstError = errorName(error);
    };
    return {
      decorateRun:
        (run: IRawProperty<Ts>["run"]): IRawProperty<Ts>["run"] =>
        (value) => {
          if (!outcomes.includes("f") && inputs.length < MAX_PINNED) inputs.push(pinOf(value));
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
        const task = owner ?? current;
        if (task === undefined) return;
        const config = details.runConfiguration;
        const examples = config.examples ?? [];
        write({
          kind: "run",
          file: task.file.filepath,
          name: nameOf(task),
          orphan: owner !== current,
          failed: details.failed,
          interrupted: details.interrupted,
          seed: details.seed,
          token,
          options: {
            path: config.path,
            plugins: config.plugins?.length ?? 0,
            noDefaultPlugins: config.noDefaultPlugins,
            reporter: config.reporter !== undefined || config.asyncReporter !== undefined,
            includeErrorInReport: config.includeErrorInReport,
          },
          pins: examples.map(pinOf),
          inputs,
          shown: examples.map((example) => stringify(example).slice(0, 160)),
          outcomes: outcomes.join(""),
          firstError,
        });
      },
    };
  });
}
