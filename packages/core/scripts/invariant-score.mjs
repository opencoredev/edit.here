// Scores the invariant suite: counts INV-* (property holds) and CEX-* (known counterexample,
// recorded with it.fails) tests that pass and are written down in INVARIANTS.md.
// Exits 1 when any test in the suite fails. Last line of output is the score.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const core = join(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = mkdtempSync(join(tmpdir(), "inv-score-"));
const ID = /^((?:INV|CEX)-[A-Z]+-\d+)\b/;

try {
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
    { cwd: core, encoding: "utf8", timeout: 300_000 },
  );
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
    console.error(run.stdout.slice(-4000), run.stderr.slice(-4000));
    console.error("FAILED:", failed.join("\n"));
    process.exit(1);
  }
  const documented = new Set(
    [
      ...readFileSync(join(core, "test/invariants/INVARIANTS.md"), "utf8").matchAll(
        /\*\*((?:INV|CEX)-[A-Z]+-\d+)\*\*/g,
      ),
    ].map((m) => m[1]),
  );
  const counted = [...passed].filter((id) => documented.has(id));
  const undocumented = [...passed].filter((id) => !documented.has(id));
  const inv = counted.filter((id) => id.startsWith("INV-")).length;
  const cex = counted.length - inv;
  process.stdout.write(
    `invariants=${inv} counterexamples=${cex} undocumented=${undocumented.join(",") || "none"}\n${inv + cex}\n`,
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
