import * as fc from "fast-check";
import { law } from "../../invariants/law";

export const laws = [
  law({
    id: "INV-OPT-01",
    claim: "adding zero keeps an integer",
    arb: fc.integer(),
    holds: (x, check) => check.is(x + 0, x),
  }),
];
