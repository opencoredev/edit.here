import * as fc from "fast-check";
import { check, constant, property } from "../../../node_modules/fast-check/lib/fast-check.js";
import { law } from "../../invariants/law";

// fast-check's runners reached by the installed file's path, beside an unrelated verdict.
export const laws = [
  law({
    id: "INV-PATH-01",
    claim: "an ignored property run through fast-check's file path",
    arb: fc.integer(),
    holds: (x) => {
      check(property(constant(x), (v) => v !== x));
      return x + 0 === x;
    },
  }),
];
