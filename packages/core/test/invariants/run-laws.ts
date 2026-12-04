import { expect, it } from "vitest";
import { evaluate, type Declaration } from "./law";

/**
 * Registers one Vitest test per declaration, for developer feedback only: each test calls the same
 * evaluator as scripts/invariant-score.mjs, which runs the laws itself, outside Vitest, and is the
 * only thing that scores them. A law's test passes when it is proven; a counterexample's test
 * passes while its pin still breaks the claim and fails with "move it to an INV" once it holds.
 */
export function runLaws(laws: readonly Declaration[]): void {
  for (const declaration of laws) {
    it(`${declaration.id}: ${declaration.claim}`, async () => {
      const evaluation = await evaluate(declaration);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const { status, reason } = evaluation.settled();
      expect({ status, reason }).toEqual({ status: "proven", reason: null });
    }, 300_000);
  }
}
