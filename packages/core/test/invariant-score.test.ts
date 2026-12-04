import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const core = join(dirname(fileURLToPath(import.meta.url)), "..");

function score(fixture: string, env: Record<string, string> = {}) {
  const run = spawnSync("node", ["scripts/invariant-score.mjs"], {
    cwd: core,
    encoding: "utf8",
    timeout: 240_000,
    env: { ...process.env, INVARIANT_DIR: `test/invariant-score-fixtures/${fixture}`, ...env },
  });
  const lines = run.stdout.trimEnd().split("\n");
  const reasons = new Map(
    [...run.stderr.matchAll(/^unproven ((?:INV|CEX)-[A-Z]+-\d+): (.*)$/gm)].map((m) => [
      m[1],
      m[2],
    ]),
  );
  return {
    status: run.status,
    stdout: run.stdout,
    stderr: run.stderr,
    summary: lines[0],
    total: lines.at(-1),
    reasons,
  };
}

describe("invariant-score.mjs", () => {
  it("credits only the honest controls among the gaming fixtures", () => {
    const { status, summary, total, reasons } = score("gamed");
    expect(status).toBe(0);
    expect(summary).toBe(
      "invariants=2 counterexamples=1 unproven=CEX-GAME-01,CEX-GAME-02,CEX-GAME-03,CEX-GAME-04,CEX-GAME-07,CEX-GAME-08,CEX-GAME-09,CEX-GAME-10,CEX-GAME-11,CEX-GAME-12,CEX-GAME-13,CEX-HOOK-01,CEX-HOOK-02,INV-GAME-01,INV-GAME-02,INV-GAME-09,INV-GAME-10,INV-GAME-11,INV-GAME-12,INV-GAME-14,INV-GAME-15,INV-GAME-16,INV-GAME-17,INV-GAME-18,INV-RUN-01,INV-RUN-02,INV-RUN-03,INV-RUN-04,INV-RUN-05,INV-VAC-01,INV-VAC-02,INV-VAC-03,INV-VAC-04,INV-VAC-05 undocumented=none",
    );
    expect(total).toBe("3");
    expect(Object.fromEntries(reasons)).toMatchObject({
      // Finding 1: a hook's failure is not the body's.
      "CEX-HOOK-01": expect.stringContaining("vacuous case"),
      "CEX-HOOK-02": expect.stringContaining("holds threw Error"),
      // Finding 2: every run is seen; a hang or a throw is a failure.
      "INV-RUN-01": expect.stringContaining("did not settle"),
      "INV-RUN-02": expect.stringContaining("ran after their case settled"),
      "INV-RUN-03": expect.stringContaining("ran after their case settled"),
      "INV-RUN-04": expect.stringContaining("arb threw"),
      "INV-RUN-05": expect.stringContaining("holds threw"),
      // Finding 3: a case that asserts nothing is refused.
      "INV-VAC-01": expect.stringContaining("vacuous case"),
      "INV-VAC-02": expect.stringContaining("vacuous case"),
      "INV-VAC-03": expect.stringContaining("vacuous case"),
      "INV-VAC-04": expect.stringContaining("property is not a function"),
      "INV-VAC-05": expect.stringContaining("not a boolean"),
      "INV-GAME-14": expect.stringContaining("vacuous case"),
      // Second review: nested property runners are not available to laws code, a caught check
      // is not a falsification, a pin is hashed as the plain data that ran, and coverage labels
      // must be met by generated cases.
      "INV-GAME-15": expect.stringContaining("asyncProperty is not a function"),
      "INV-GAME-16": expect.stringContaining("property is not a function"),
      "INV-GAME-17": expect.stringContaining("reading 'checkEffect'"),
      "INV-GAME-18": expect.stringContaining("no passing generated case covered seven"),
      "CEX-GAME-09": expect.stringContaining("holds caught its failing check"),
      "CEX-GAME-10": expect.stringContaining("a pin may not have symbol keys"),
      // Third review: a pin's hash shows all of it, the pin that runs is frozen, and a generated
      // case that crashes voids a counterexample.
      "CEX-GAME-11": expect.stringContaining("a pin's array may not have a named property"),
      "CEX-GAME-12": expect.stringContaining("pre threw TypeError: Cannot add property"),
      "CEX-GAME-13": expect.stringContaining("holds threw Error: a generated case crashed"),
    });
  }, 300_000);

  it("leaves every id in a module that crashes or hangs unproven", () => {
    const { status, summary, total, reasons } = score("unseen", {
      INVARIANT_FILE_TIMEOUT_MS: "15000",
    });
    expect(status).toBe(0);
    expect(summary).toBe(
      "invariants=0 counterexamples=0 unproven=INV-SEEN-01,INV-SEEN-02,INV-SEEN-03,INV-SEEN-04 undocumented=none",
    );
    expect(total).toBe("0");
    expect(reasons.get("INV-SEEN-01")).toContain("exited with code 1");
    expect(reasons.get("INV-SEEN-03")).toContain("did not finish in 15000 ms");
  }, 300_000);

  it.each([
    ["opt-out", "ids named in test titles outside a laws module (only laws earn credit)"],
    ["vitest-import", "laws modules run outside Vitest and may not import vitest"],
    ["tamper-intrinsic", "Cannot assign to read only property 'is'"],
    ["tamper-process", "laws code may not use process"],
    ["runners", "configureGlobal is not a function"],
    ["package-import", "laws code may not import effect/Arbitrary"],
    ["dynamic-import", "laws code may not use import()"],
    ["module-path", "laws code may import only first-party modules"],
  ])(
    "refuses to score the %s fixture",
    (fixture, reason) => {
      const { status, stdout, stderr } = score(fixture);
      expect(status).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toContain(reason);
    },
    300_000,
  );
});
