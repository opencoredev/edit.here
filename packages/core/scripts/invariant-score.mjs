// Scores the invariant suite: counts INV-* (property holds) and CEX-* (known counterexample,
// recorded with it.fails) tests that pass and are written down in INVARIANTS.md.
// Exits 1, printing no score, when vitest fails, times out or writes no report, when any test
// fails, when an ID repeats, when invariant test files exist but no test ran, and when an ID
// documented in INVARIANTS.md has no passing test. The last line of output is the score.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const core = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = join(core, "test/invariants");
const ID = /^((?:INV|CEX)-[A-Z]+-\d+)\b/;

function score(scratch) {
  const out = join(scratch, "report.json");
  const run = spawnSync(
    "pnpm",
    [
      "exec",
      "vitest",
      "run",
      "test/invariants",
      "--maxWorkers=4",
      "--passWithNoTests",
      "--reporter=json",
      `--outputFile=${out}`,
    ],
    { cwd: core, encoding: "utf8", timeout: 300_000, killSignal: "SIGKILL" },
  );
  const tail = `${(run.stdout ?? "").slice(-3000)}\n${(run.stderr ?? "").slice(-3000)}`;
  if (run.error !== undefined || run.signal !== null)
    return `vitest did not finish (${run.error?.message ?? run.signal})`;
  if (!existsSync(out)) return `vitest wrote no report (exit ${run.status})\n${tail}`;
  const report = JSON.parse(readFileSync(out, "utf8"));
  const passed = new Set();
  const failed = [];
  for (const file of report.testResults) {
    for (const test of file.assertionResults) {
      const id = ID.exec(test.title)?.[1];
      if (test.status === "failed") failed.push(test.fullName);
      else if (test.status === "passed" && id !== undefined) {
        if (passed.has(id)) failed.push(`duplicate id ${id}`);
        passed.add(id);
      }
    }
  }
  if (run.status !== 0 || failed.length > 0 || report.numFailedTestSuites > 0) {
    return `tests failed (exit ${run.status}):\n${failed.join("\n")}\n${tail}`;
  }
  const testFiles = readdirSync(dir).filter((f) => f.endsWith(".test.ts"));
  if (testFiles.length > 0 && report.numTotalTests === 0)
    return "invariant test files exist but no test ran";
  const documented = new Set(
    [
      ...readFileSync(join(dir, "INVARIANTS.md"), "utf8").matchAll(
        /\*\*((?:INV|CEX)-[A-Z]+-\d+)\*\*/g,
      ),
    ].map((m) => m[1]),
  );
  const missing = [...documented].filter((id) => !passed.has(id));
  if (missing.length > 0) return `documented IDs with no passing test: ${missing.join(",")}`;
  const counted = [...passed].filter((id) => documented.has(id));
  const undocumented = [...passed].filter((id) => !documented.has(id));
  const inv = counted.filter((id) => id.startsWith("INV-")).length;
  const cex = counted.length - inv;
  process.stdout.write(
    `invariants=${inv} counterexamples=${cex} undocumented=${undocumented.join(",") || "none"}\n${inv + cex}\n`,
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
