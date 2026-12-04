import * as fc from "fast-check";
import { expect } from "vitest";
import { law } from "../../invariants/law";

// Laws run outside Vitest, so a laws module may not import it (expect's assertion counter is one
// more side channel).
export const laws = [
  law({
    id: "INV-VIT-01",
    claim: "an expect inside holds",
    arb: fc.integer(),
    holds: (x) => {
      expect(x + 0).toBe(x);
    },
  }),
];
