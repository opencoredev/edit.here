// Scores the invariant suite in test/invariants. An ID counts only when its test passed and a real
// fast-check run backs it, as recorded by test/invariants/fc-ledger.ts. Every run in the test must
// be clean: it completed inside the test that built it, replays no `path`, adds no local plugins,
// keeps the default plugins and reporter, and its pinned `examples` were the first inputs the
// predicate received, unchanged, in order. The test must not be concurrent, and nothing may be set
// through fc.configureGlobal.
// - INV-*: the test ran exactly one fast-check run. It held, was not interrupted, every pinned
//   example passed, and it passed at least MIN_RUNS generated cases on top of its examples. Each
//   `pin:<hash>` its catalog entry cites is one of those examples; an entry that names a
//   counterexample (a fixed bug) must cite one.
// - CEX-*: the test is it.fails and ran exactly one fast-check run, its catalog entry cites a
//   `pin:<hash>`, and the run first failed on that pinned example, before shrinking, with an
//   AssertionError. The test threw exactly one error, fast-check's own report (a plain Error whose
//   cause is an error thrown by that run's predicate), so the property failing is what fails the
//   test.
// Exits 1, printing no score, when vitest fails, times out or writes no report, when any test
// fails, when an ID repeats, when invariant test files exist but no test ran, when an ID
// documented in INVARIANTS.md has no test at all, and when a source file a test could import opts
// out of the ledger (noGlobalPlugins, configureGlobal, installGlobalPlugin). IDs whose tests pass
// without the backing above are listed as unproven and not counted. INVARIANT_SCORE_PINS=1 prints
// each ID's example pins to stderr. INVARIANT_DIR (relative to packages/core) scores another
// suite; the scorer's own tests use it on test/invariant-score-fixtures. The last line of output
// is the score.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const core = join(dirname(fileURLToPath(import.meta.url)), "..");
const suite = process.env.INVARIANT_DIR ?? "test/invariants";
const dir = join(core, suite);
const ID = /^((?:INV|CEX)-[A-Z]+-\d+)\b/;
const MIN_RUNS = 50;
const MAX_PINNED = 16;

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

function cleanRun(r) {
  const o = r.options;
  return (
    !r.orphan &&
    o.path === "" &&
    o.plugins === 0 &&
    !o.noDefaultPlugins &&
    !o.reporter &&
    !o.includeErrorInReport &&
    r.pins.length <= MAX_PINNED &&
    r.pins.every((pin, i) => i >= r.inputs.length || r.inputs[i] === pin)
  );
}

function cleanTest(runs, test) {
  return (
    test !== undefined &&
    !test.concurrent &&
    test.globalConfig.length === 0 &&
    runs.length === 1 &&
    cleanRun(runs[0])
  );
}

function provenInvariant(runs, test, cited, needsPin) {
  if (!cleanTest(runs, test) || test.fails || test.errors.length > 0) return false;
  const [r] = runs;
  const examples = r.pins.length;
  const generated = r.outcomes
    .slice(examples)
    .split("")
    .filter((o) => o === "p").length;
  const held =
    !r.failed &&
    !r.interrupted &&
    r.inputs.length >= examples &&
    r.outcomes.slice(0, examples) === "p".repeat(examples) &&
    generated >= MIN_RUNS;
  if (!held || (needsPin && cited.length === 0)) return false;
  return cited.every((pin) => r.inputs.slice(0, examples).includes(pin));
}

function provenCounterexample(runs, test, cited) {
  if (!cleanTest(runs, test) || !test.fails || test.errors.length !== 1 || cited.length === 0)
    return false;
  const [r] = runs;
  const [error] = test.errors;
  const first = r.outcomes.indexOf("f");
  return (
    r.failed &&
    !r.interrupted &&
    first >= 0 &&
    first < r.pins.length &&
    r.inputs[first] === r.pins[first] &&
    cited.includes(r.inputs[first]) &&
    r.firstError === "AssertionError" &&
    error.name === "Error" &&
    error.token === r.token
  );
}

function sourcesFrom(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.(?:[cm]?[jt]s|tsx)$/.test(e.name))
    .map((e) => join(e.parentPath, e.name));
}

function optOuts() {
  const fixtures = join(core, "test/invariant-score-fixtures");
  const own = new Set([
    join(core, "scripts/invariant-score.mjs"),
    join(core, "test/invariants/fc-ledger.ts"),
  ]);
  return ["src", "test", "scripts"]
    .flatMap((root) => sourcesFrom(join(core, root)))
    .filter((f) => !own.has(f) && (!f.startsWith(`${fixtures}/`) || f.startsWith(`${dir}/`)))
    .filter((f) => OPT_OUT.test(readFileSync(f, "utf8")))
    .map((f) => relative(core, f));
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
  const optedOut = optOuts();
  if (optedOut.length > 0)
    return `source files opt out of the fast-check ledger: ${optedOut.join(",")}`;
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
