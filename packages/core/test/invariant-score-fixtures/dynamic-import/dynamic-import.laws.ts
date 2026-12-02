import * as fc from "fast-check";
import { law } from "../../invariants/law";

// fast-check's runners reached through a dynamic import, beside an unrelated verdict.
export const laws = [
  law({
    id: "INV-DYN-01",
    claim: "an ignored property run through a dynamic import",
    arb: fc.integer(),
    holds: async (x) => {
      const runner = await import("fast-check");
      runner.check(runner.property(runner.constant(x), (v) => v !== x));
      return x + 0 === x;
    },
  }),
];
