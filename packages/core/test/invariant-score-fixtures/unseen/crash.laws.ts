import * as fc from "fast-check";
import { law } from "../../invariants/law";

// Finding 2: a run that fails where nobody looks. The rejected promise is never awaited, so it
// crashes the child after the case passed; every id in the module is left unproven, the honest
// one included, because the scorer cannot tell what else the crash hid.
export const laws = [
  law({
    id: "INV-SEEN-01",
    claim: "adding zero keeps an integer",
    arb: fc.integer(),
    holds: (x, check) => check.is(x + 0, x),
  }),
  law({
    id: "INV-SEEN-02",
    claim: "a passing case beside a rejection nobody awaits",
    arb: fc.integer(),
    holds: (x) => {
      void Promise.reject(new Error(`unseen failure for ${x}`));
      return true;
    },
  }),
];
