// Scores the invariant suite in test/invariants. An ID counts only when its test passed and a real
// fast-check run backs it, as recorded by test/invariants/fc-ledger.ts:
// - INV-*: at least one fast-check run happened inside the test, every run held, none was
//   interrupted, every pinned `examples` entry ran and passed, and each run passed at least
//   MIN_RUNS generated cases on top of its examples. Each `pin:<hash>` its catalog entry cites
//   names an example that ran and passed; an entry that names a counterexample (a fixed bug) must
//   cite one.
// - CEX-*: the test is it.fails, its catalog entry cites a `pin:<hash>`, and a fast-check run in it
//   first failed on that pinned example, before shrinking, with an AssertionError. The test threw
//   exactly one error, and that error is the run's own report (it names the run's seed and path),
//   so the property failing is what fails the test.
// Exits 1, printing no score, when vitest fails, times out or writes no report, when any test
// fails, when an ID repeats, when invariant test files exist but no test ran, when an ID
// documented in INVARIANTS.md has no test at all, and when a test file opts out of the ledger
// (noGlobalPlugins, configureGlobal, installGlobalPlugin). IDs whose tests pass without the
// backing above are listed as unproven and not counted. INVARIANT_SCORE_PINS=1 prints each ID's
// example pins to stderr. INVARIANT_DIR (relative to packages/core) scores another suite; the
// scorer's own tests use it on test/invariant-score-fixtures. The last line of output is the score.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const core = join(dirname(fileURLToPath(import.meta.url)), "..");
const suite = process.env.INVARIANT_DIR ?? "test/invariants";
const dir = join(core, suite);
const ID = /^((?:INV|CEX)-[A-Z]+-\d+)\b/;
const MIN_RUNS = 50;

const OPT_OUT = /\b(noGlobalPlugins|configureGlobal|installGlobalPlugin)\b/;

function readLedger(ledgerDir) {
  const runs = new Map();
  const tests = new Map();
  for (const name of readdirSync(ledgerDir).filter((f) => f.endsWith(".jsonl"))) {
    for (const line of readFileSync(join(ledgerDir, name), "utf8").split("\n")) {
      if (line === "") continue;
      const entry = JSON.parse(line);
      const key = `${entry.file}|${entry.name}`;
      if (entry.kind === "test") tests.set(key, entry);
      else runs.set(key, [...(runs.get(key) ?? []), entry]);
    }
  }
  return { runs, tests };
}

function ranAndPassed(run, pin) {
  return run.pins.some((p, index) => p === pin && run.outcomes[index] === "p");
}

function provenInvariant(runs, test, cited, needsPin) {
  if (runs.length === 0 || test === undefined || test.fails || test.errors.length > 0) return false;
  const held = runs.every((r) => {
    const examples = r.pins.length;
    const generated = r.outcomes
      .slice(examples)
      .split("")
      .filter((o) => o === "p").length;
    return (
      !r.failed &&
      !r.interrupted &&
      r.outcomes.slice(0, examples) === "p".repeat(examples) &&
      generated >= MIN_RUNS
    );
  });
  if (!held || (needsPin && cited.length === 0)) return false;
  return cited.every((pin) => runs.some((r) => ranAndPassed(r, pin)));
}

function provenCounterexample(runs, test, cited) {
  if (test === undefined || !test.fails || test.errors.length !== 1 || cited.length === 0)
    return false;
  return runs.some((r) => {
    const first = r.outcomes.indexOf("f");
    return (
      r.failed &&
      !r.interrupted &&
      first >= 0 &&
      first < r.pins.length &&
      cited.includes(r.pins[first]) &&
      r.firstError === "AssertionError" &&
      test.errors[0].includes(`seed: ${r.seed}, path: "${r.path}"`)
    );
  });
}

function score(scratch) {
  const out = join(scratch, "report.json");
  const ledgerDir = join(scratch, "ledger");
  mkdirSync(ledgerDir);
  const run = spawnSync(
    "pnpm",
    [
      "exec",
      "vitest",
      "run",
      "--config=scripts/invariant.vitest.config.ts",
      "--maxWorkers=4",
      "--passWithNoTests",
      "--reporter=json",
      `--outputFile=${out}`,
    ],
    {
      cwd: core,
      encoding: "utf8",
      timeout: 300_000,
      killSignal: "SIGKILL",
      env: { ...process.env, FC_LEDGER_DIR: ledgerDir, INVARIANT_DIR: suite },
    },
  );
  const tail = `${(run.stdout ?? "").slice(-3000)}\n${(run.stderr ?? "").slice(-3000)}`;
  if (run.error !== undefined || run.signal !== null)
    return `vitest did not finish (${run.error?.message ?? run.signal})`;
  if (!existsSync(out)) return `vitest wrote no report (exit ${run.status})\n${tail}`;
  const report = JSON.parse(readFileSync(out, "utf8"));
  const { runs: ledger, tests } = readLedger(ledgerDir);
  const catalog = readFileSync(join(dir, "INVARIANTS.md"), "utf8");
  const entries = new Map(
    [...catalog.matchAll(/^- \*\*((?:INV|CEX)-[A-Z]+-\d+)\*\*(.*)$/gm)].map((m) => [m[1], m[2]]),
  );
  const seen = new Set();
  const passed = new Set();
  const unproven = [];
  const failed = [];
  for (const file of report.testResults) {
    for (const test of file.assertionResults) {
      const id = ID.exec(test.title)?.[1];
      if (test.status === "failed") failed.push(test.fullName);
      if (id === undefined) continue;
      if (seen.has(id)) failed.push(`duplicate id ${id}`);
      seen.add(id);
      if (test.status !== "passed") continue;
      const key = `${file.name}|${test.fullName}`;
      const runs = ledger.get(key) ?? [];
      const entry = entries.get(id) ?? "";
      const cited = [...entry.matchAll(/`pin:([0-9a-f]{12})`/g)].map((m) => m[1]);
      if (process.env.INVARIANT_SCORE_PINS === "1") {
        for (const r of runs)
          r.pins.forEach((pin, i) =>
            process.stderr.write(`${id} pin:${pin} ${r.outcomes[i] ?? "-"} ${r.shown[i]}\n`),
          );
      }
      const ok = id.startsWith("INV-")
        ? provenInvariant(runs, tests.get(key), cited, /counterexample/i.test(entry))
        : provenCounterexample(runs, tests.get(key), cited);
      if (ok) passed.add(id);
      else unproven.push(id);
    }
  }
  if (run.status !== 0 || failed.length > 0 || report.numFailedTestSuites > 0) {
    return `tests failed (exit ${run.status}):\n${failed.join("\n")}\n${tail}`;
  }
  const testFiles = readdirSync(dir).filter((f) => f.endsWith(".test.ts"));
  const optOuts = testFiles.filter((f) => OPT_OUT.test(readFileSync(join(dir, f), "utf8")));
  if (optOuts.length > 0)
    return `test files opt out of the fast-check ledger: ${optOuts.join(",")}`;
  if (testFiles.length > 0 && report.numTotalTests === 0)
    return "invariant test files exist but no test ran";
  const missing = [...entries.keys()].filter((id) => !seen.has(id));
  if (missing.length > 0) return `documented IDs with no test: ${missing.join(",")}`;
  const counted = [...passed].filter((id) => entries.has(id));
  const undocumented = [...passed].filter((id) => !entries.has(id));
  const inv = counted.filter((id) => id.startsWith("INV-")).length;
  const cex = counted.length - inv;
  process.stdout.write(
    `invariants=${inv} counterexamples=${cex} unproven=${unproven.toSorted().join(",") || "none"} undocumented=${undocumented.join(",") || "none"}\n${inv + cex}\n`,
  );
  return null;
}

const scratch = mkdtempSync(join(tmpdir(), "inv-score-"));
let failure;
try {
  failure = score(scratch);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
if (failure !== null) {
  console.error(`invariant-score: ${failure}`);
  process.exitCode = 1;
}
