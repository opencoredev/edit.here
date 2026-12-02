// Scores the invariant suite in test/invariants. An ID counts only when its test passed and a real
// fast-check run backs it, as recorded by test/invariants/fc-ledger.ts:
// - INV-*: at least one fc.assert/fc.check ran inside the test, every run held, none was
//   interrupted, and each run passed at least MIN_RUNS generated cases. An INV whose catalog entry
//   names a counterexample (a fixed bug) must also have that case pinned as an `examples` entry.
// - CEX-*: the test is it.fails and a fast-check run inside it failed on a pinned `examples` entry
//   (the failing run index is within the examples) with an assertion, not a crash.
// Exits 1, printing no score, when vitest fails, times out or writes no report, when any test
// fails, when an ID repeats, when invariant test files exist but no test ran, and when an ID
// documented in INVARIANTS.md has no test at all. IDs whose tests pass without the fast-check
// backing above are listed as unproven and not counted. The last line of output is the score.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const core = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(core, "test/invariants");
const ID = /^((?:INV|CEX)-[A-Z]+-\d+)\b/;
const MIN_RUNS = 50;

function readLedger(ledgerDir) {
  const runs = new Map();
  for (const name of readdirSync(ledgerDir).filter((f) => f.endsWith(".jsonl"))) {
    for (const line of readFileSync(join(ledgerDir, name), "utf8").split("\n")) {
      if (line === "") continue;
      const run = JSON.parse(line);
      const key = `${run.file}|${run.name}`;
      runs.set(key, [...(runs.get(key) ?? []), run]);
    }
  }
  return runs;
}

function proven(id, runs, needsExample) {
  if (runs.length === 0) return false;
  if (id.startsWith("INV-")) {
    return (
      runs.every((r) => !r.failed && !r.interrupted && r.numRuns >= MIN_RUNS) &&
      (!needsExample || runs.some((r) => r.examples > 0))
    );
  }
  return runs.some(
    (r) =>
      r.failed &&
      !r.interrupted &&
      r.examples > 0 &&
      r.numRuns <= r.examples &&
      (r.error === null || r.error === "AssertionError"),
  );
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
      env: { ...process.env, FC_LEDGER_DIR: ledgerDir },
    },
  );
  const tail = `${(run.stdout ?? "").slice(-3000)}\n${(run.stderr ?? "").slice(-3000)}`;
  if (run.error !== undefined || run.signal !== null)
    return `vitest did not finish (${run.error?.message ?? run.signal})`;
  if (!existsSync(out)) return `vitest wrote no report (exit ${run.status})\n${tail}`;
  const report = JSON.parse(readFileSync(out, "utf8"));
  const ledger = readLedger(ledgerDir);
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
      const runs = ledger.get(`${file.name}|${test.fullName}`) ?? [];
      const needsExample = /counterexample/i.test(entries.get(id) ?? "");
      if (proven(id, runs, needsExample)) passed.add(id);
      else unproven.push(id);
    }
  }
  if (run.status !== 0 || failed.length > 0 || report.numFailedTestSuites > 0) {
    return `tests failed (exit ${run.status}):\n${failed.join("\n")}\n${tail}`;
  }
  const testFiles = readdirSync(dir).filter((f) => f.endsWith(".test.ts"));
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
