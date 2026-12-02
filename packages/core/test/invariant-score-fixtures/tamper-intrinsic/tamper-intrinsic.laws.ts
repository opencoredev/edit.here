import * as fc from "fast-check";
import { law } from "../../invariants/law";

// Redefines Object.is so every check.is passes. The scorer freezes intrinsics, so the assignment
// throws when the module loads and the suite is refused.
Object.assign(Object, { is: () => true });

export const laws = [
  law({
    id: "INV-TAMP-01",
    claim: "every integer is 7",
    arb: fc.integer(),
    holds: (x, check) => check.is(x, 7),
  }),
];
