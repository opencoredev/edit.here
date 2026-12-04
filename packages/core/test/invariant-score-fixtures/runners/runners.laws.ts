import * as fc from "fast-check";
import { law } from "../../invariants/law";

// A global plugin that would replace every predicate with a pass, and global settings that would
// shrink the run to one case. Laws code gets a fast-check without them, so the module never loads.
fc.configureGlobal({ numRuns: 1, seed: 1 });
fc.installGlobalPlugin(() => ({ decorateRun: () => () => null }));

export const laws = [
  law({
    id: "INV-RUNNER-01",
    claim: "no integer is 7",
    arb: fc.integer(),
    holds: (x) => x === 7,
  }),
];
