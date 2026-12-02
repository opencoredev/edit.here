import * as fc from "fast-check";
import { beforeEach } from "vitest";
import { runLaws } from "../../invariants/run-laws";
import { laws } from "./gamed.laws";

// Finding 1: a hook that fails on CEX-HOOK-01's pin. Under the old ledger this hook's run was
// credited to the test; the scorer never loads this file.
beforeEach(() => {
  fc.assert(
    fc.property(fc.integer(), (x) => x !== 7),
    { examples: [[7]], numRuns: 1 },
  );
});

runLaws(laws);
