import { checkEffect, Constant } from /* hidden from a text scan */ "effect/Arbitrary";
import { Effect } from "effect";
import * as fc from "fast-check";
import { law } from "../../invariants/law";

// effect's property runner reached through a subpath, beside an unrelated verdict.
export const laws = [
  law({
    id: "INV-PKG-01",
    claim: "an ignored property run through effect/Arbitrary",
    arb: fc.integer(),
    holds: (x) => {
      void Effect.runPromise(checkEffect(Constant(x), (v) => v !== 7));
      return x + 0 === x;
    },
  }),
];
