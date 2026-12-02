import * as fc from "fast-check";
import { expect, it } from "vitest";
import { comboMatches, keybindsForScope } from "../../src/index";
import { ALL_COMBOS, canonicalInput, inputArb, laws, SCOPES, variants } from "./keybinds.laws";
import { runLaws } from "./run-laws";

runLaws(laws);

it("no catalog combo variant, nor 2000 sampled presses, matches two actions of one scope", () => {
  const presses = [
    ...ALL_COMBOS.flatMap(({ combo }) => variants(canonicalInput(combo))),
    ...fc.sample(inputArb, 2000),
  ];
  for (const scope of SCOPES) {
    const entries = keybindsForScope(scope);
    for (const press of presses) {
      const hits = entries
        .filter((e) => e.keys.some((c) => comboMatches(c, press)))
        .map((e) => e.action);
      expect({ press, hits: hits.length <= 1 ? [] : hits }).toEqual({ press, hits: [] });
    }
  }
});
