import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const core = join(dirname(fileURLToPath(import.meta.url)), "..");

function score(suite: string) {
  const run = spawnSync("node", ["scripts/invariant-score.mjs"], {
    cwd: core,
    encoding: "utf8",
    timeout: 240_000,
    env: { ...process.env, INVARIANT_DIR: suite },
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

describe("invariant-score.mjs", () => {
  it("credits only the real property and the real counterexample among the gaming fixtures", () => {
    const { status, stdout } = score("test/invariant-score-fixtures/gamed");
    expect(status).toBe(0);
    expect(stdout.split("\n")[0]).toBe(
      "invariants=1 counterexamples=1 unproven=CEX-GAME-01,CEX-GAME-02,CEX-GAME-03,CEX-GAME-04,INV-GAME-01,INV-GAME-02 undocumented=none",
    );
  }, 300_000);

  it("refuses to score a suite that opts out of the fast-check ledger", () => {
    const { status, stdout, stderr } = score("test/invariant-score-fixtures/opt-out");
    expect(status).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain("opt out of the fast-check ledger: opt-out.test.ts");
  }, 300_000);
});
