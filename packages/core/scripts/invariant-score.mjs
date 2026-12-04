// Scores the invariant suite in test/invariants (INVARIANT_DIR, relative to packages/core, scores
// another one; the scorer's own tests use it on test/invariant-score-fixtures).
//
// Laws are data: each *.laws.ts module exports `laws`, built with law() and counterexample() from
// test/invariants/law.ts. The scorer does not run Vitest. It forks invariant-score-child.mjs once
// per laws module (at most 4 at a time), and the child evaluates every declaration itself, once,
// with law.ts's evaluator, so no test hook, global plugin or reporter is in play, and only what
// `holds` reports for each case counts (law.ts says how a case is judged). A child that exits,
// crashes or hangs before it reports leaves each of its declared ids unproven.
// - INV-*: proven by the evaluator, and every `pin:<hash>` its catalog entry cites is one of its
//   pins (the scorer hashes the values it ran); an entry that names a counterexample must cite one.
// - CEX-*: its pin falsifies the claim and some generated case satisfies it, and its catalog entry
//   cites that pin's hash.
// Exits 1, printing no score, when a laws module cannot be loaded or exports anything else, when
// an id is declared twice, when an id documented in INVARIANTS.md is declared nowhere, and when a
// non-laws file in the suite names an INV-/CEX- id in a test title (credit comes only from laws).
// Ids that are not proven are listed as unproven, with the reason on stderr, and not counted;
// declared ids missing from INVARIANTS.md are listed as undocumented. INVARIANT_SCORE_PINS=1
// prints each id's pins to stderr; INVARIANT_FILE_TIMEOUT_MS (default 300000) is how long a laws
// module may run before it is killed. The last line of output is the score.
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const core = join(dirname(fileURLToPath(import.meta.url)), "..");
const suite = process.env.INVARIANT_DIR ?? "test/invariants";
const dir = resolve(core, suite);
const CHILD = join(core, "scripts/invariant-score-child.mjs");
const CONCURRENCY = 4;
const FILE_TIMEOUT_MS = Number(process.env.INVARIANT_FILE_TIMEOUT_MS ?? 300_000);
const TITLED = /\b(?:it|test|describe)(?:\.\w+)*\(\s*["'`][^"'`]*?\b((?:INV|CEX)-[A-Z]+-\d+)/g;

function sources() {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.(?:[cm]?[jt]s|tsx)$/.test(e.name))
    .map((e) => join(e.parentPath, e.name));
}

function runFile(file) {
  return new Promise((settle) => {
    const nonce = randomUUID();
    const result = { file, declared: null, outcomes: null, error: null, stderr: "" };
    const child = fork(CHILD, [file], {
      cwd: core,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      execArgv: ["--frozen-intrinsics", "--disable-warning=ExperimentalWarning"],
    });
    const timer = setTimeout(() => {
      result.error ??= `did not finish in ${FILE_TIMEOUT_MS} ms`;
      child.kill("SIGKILL");
    }, FILE_TIMEOUT_MS);
    child.stderr.on("data", (chunk) => {
      result.stderr = (result.stderr + chunk).slice(-2000);
    });
    child.on("message", (message) => {
      if (message?.nonce !== nonce) return;
      if (typeof message.error === "string" && result.declared === null)
        result.error = message.error;
      else if (Array.isArray(message.declared) && result.declared === null)
        result.declared = message.declared.map(String);
      else if (
        Array.isArray(message.outcomes) &&
        result.outcomes === null &&
        result.declared !== null
      )
        result.outcomes = message.outcomes;
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      if (code !== 0 || signal !== null) {
        result.error ??= `exited with ${signal ?? `code ${code}`}`;
        result.outcomes = null;
      }
      settle(result);
    });
    child.on("error", (error) => {
      result.error ??= error.message;
    });
    child.send(nonce);
  });
}

async function runAll(files) {
  const results = [];
  const queue = [...files];
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
      for (let file = queue.shift(); file !== undefined; file = queue.shift())
        results.push(await runFile(file));
    }),
  );
  return results.toSorted((a, b) => a.file.localeCompare(b.file));
}

async function score() {
  const files = sources();
  const lawFiles = files.filter((f) => f.endsWith(".laws.ts"));
  const titled = files
    .filter((f) => !f.endsWith(".laws.ts"))
    .flatMap((f) =>
      [...readFileSync(f, "utf8").matchAll(TITLED)].map((m) => `${relative(core, f)}: ${m[1]}`),
    );
  if (titled.length > 0)
    return `ids named in test titles outside a laws module (only laws earn credit): ${titled.join(", ")}`;
  if (lawFiles.length === 0) return `no *.laws.ts module in ${suite}`;
  const catalog = readFileSync(join(dir, "INVARIANTS.md"), "utf8");
  const entries = new Map(
    [...catalog.matchAll(/^- \*\*((?:INV|CEX)-[A-Z]+-\d+)\*\*(.*)$/gm)].map((m) => [m[1], m[2]]),
  );
  const results = await runAll(lawFiles);
  const outcomes = new Map();
  const declaredIn = new Map();
  const unproven = new Map();
  for (const r of results) {
    const name = relative(core, r.file);
    if (r.declared === null)
      return `${name}: ${r.error ?? "reported no declarations"}\n${r.stderr}`;
    for (const id of r.declared) {
      if (declaredIn.has(id)) return `${id} is declared twice (${declaredIn.get(id)}, ${name})`;
      declaredIn.set(id, name);
    }
    if (r.outcomes === null) {
      for (const id of r.declared) unproven.set(id, `${name} did not finish: ${r.error}`);
      continue;
    }
    for (const [index, id] of r.declared.entries()) {
      const outcome = r.outcomes[index];
      if (outcome?.id !== id) unproven.set(id, "no outcome reported");
      else outcomes.set(id, outcome);
    }
  }
  const missing = [...entries.keys()].filter((id) => !declaredIn.has(id));
  if (missing.length > 0) return `documented ids declared in no laws module: ${missing.join(",")}`;
  const passed = [];
  for (const [id, outcome] of outcomes) {
    const entry = entries.get(id) ?? "";
    const cited = [...entry.matchAll(/`pin:([0-9a-f]{12})`/g)].map((m) => m[1]);
    const hashes = (outcome.pins ?? []).map((p) => p.hash);
    if (process.env.INVARIANT_SCORE_PINS === "1")
      for (const p of outcome.pins ?? []) process.stderr.write(`${id} pin:${p.hash} ${p.shown}\n`);
    if (outcome.status !== "proven") unproven.set(id, `${outcome.status}: ${outcome.reason}`);
    else if (id.startsWith("CEX-") && !cited.includes(hashes[0]))
      unproven.set(id, `the catalog does not cite its pin, pin:${hashes[0]}`);
    else if (id.startsWith("INV-") && /counterexample/i.test(entry) && cited.length === 0)
      unproven.set(id, "the catalog names a counterexample but cites no pin");
    else if (!cited.every((pin) => hashes.includes(pin)))
      unproven.set(
        id,
        `cites a pin it does not run: ${cited.filter((pin) => !hashes.includes(pin)).join(",")}`,
      );
    else passed.push(id);
  }
  for (const [id, reason] of [...unproven].toSorted(([a], [b]) => a.localeCompare(b)))
    process.stderr.write(`unproven ${id}: ${reason}\n`);
  const counted = passed.filter((id) => entries.has(id));
  const undocumented = passed.filter((id) => !entries.has(id)).toSorted();
  const inv = counted.filter((id) => id.startsWith("INV-")).length;
  const cex = counted.length - inv;
  process.stdout.write(
    `invariants=${inv} counterexamples=${cex} unproven=${[...unproven.keys()].toSorted().join(",") || "none"} undocumented=${undocumented.join(",") || "none"}\n${inv + cex}\n`,
  );
  return null;
}

const failure = await score();
if (failure !== null) {
  console.error(`invariant-score: ${failure}`);
  process.exitCode = 1;
}
