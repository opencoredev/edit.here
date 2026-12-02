import * as fc from "fast-check";
import { law } from "../../invariants/law";

// Finding 2: a run that never ends. The busy loop blocks the child's event loop, so no case
// timeout can fire; the parent kills the child at its file deadline and leaves both ids unproven.
export const laws = [
  law({
    id: "INV-SEEN-03",
    claim: "adding zero keeps an integer",
    arb: fc.integer(),
    holds: (x, check) => check.is(x + 0, x),
  }),
  law({
    id: "INV-SEEN-04",
    claim: "a case that spins forever",
    arb: fc.integer(),
    holds: () => {
      for (;;);
    },
  }),
];
