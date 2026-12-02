import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  comboMatches,
  formatKeyCombo,
  KEYBIND_CATALOG,
  KEYBIND_ENTRIES,
  keybindsForScope,
  matchKeybind,
  parseKeyCombo,
  type KeybindScope,
  type KeyCombo,
  type KeyInput,
} from "../../src/index";

const SCOPES: readonly KeybindScope[] = ["global", "image", "video"];
const ALL_COMBOS = KEYBIND_ENTRIES.flatMap((entry) =>
  entry.keys.map((combo) => ({ entry, combo })),
);
const isLetter = (key: string) => key.length === 1 && /[a-z]/i.test(key);

/** The key event a person produces for a combo: letters come in upper case with Shift. */
function canonicalInput(combo: KeyCombo, mod: "meta" | "ctrl" = "meta"): KeyInput {
  const parsed = parseKeyCombo(combo);
  return {
    key: isLetter(parsed.key) && parsed.shift ? parsed.key.toUpperCase() : parsed.key,
    metaKey: parsed.mod && mod === "meta",
    ctrlKey: parsed.mod && mod === "ctrl",
    shiftKey: parsed.shift,
    altKey: parsed.alt,
  };
}

/** A press and its Shift and letter-case variants. */
const variants = (input: KeyInput): readonly KeyInput[] =>
  [false, true].flatMap((shiftKey) =>
    [input.key, input.key.toUpperCase(), input.key.toLowerCase()].map((key) => ({
      ...input,
      key,
      shiftKey,
    })),
  );

const keyArb = fc.oneof(
  fc.constantFrom(
    " ",
    "Enter",
    "Escape",
    "Backspace",
    "Delete",
    "ArrowLeft",
    "ArrowUp",
    "?",
    "+",
    "=",
    "-",
    "[",
    "]",
    "0",
    "1",
    "9",
  ),
  fc.constantFrom(..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"),
  fc.string({ maxLength: 4 }),
);
const inputArb: fc.Arbitrary<KeyInput> = fc.record({
  key: keyArb,
  metaKey: fc.boolean(),
  ctrlKey: fc.boolean(),
  shiftKey: fc.boolean(),
  altKey: fc.boolean(),
});
const scopeArb = fc.constantFrom<KeybindScope | null>(null, ...SCOPES);
const modifierArb = fc.subarray(["Mod", "Shift", "Alt"] as const);

describe("keybind catalog invariants", () => {
  it("INV-KEY-01: KEYBIND_ENTRIES lists every catalog action exactly once, in declaration order, unchanged", () => {
    expect(KEYBIND_ENTRIES.map((e) => e.action)).toEqual(Object.keys(KEYBIND_CATALOG));
    for (const entry of KEYBIND_ENTRIES) {
      const def = KEYBIND_CATALOG[entry.action];
      expect({ scope: entry.scope, keys: entry.keys, label: entry.label }).toEqual({
        scope: def.scope,
        keys: def.keys,
        label: def.label,
      });
      expect(entry.action.startsWith(`${entry.scope}.`)).toBe(true);
    }
    const actions = Object.keys(KEYBIND_CATALOG);
    fc.assert(
      fc.property(fc.nat({ max: actions.length - 1 }), (index) => {
        const action = actions[index];
        const at = KEYBIND_ENTRIES.flatMap((e, i) => (e.action === action ? [i] : []));
        expect(at).toEqual([index]);
        const entry = KEYBIND_ENTRIES[index];
        if (entry === undefined) return false;
        const def = KEYBIND_CATALOG[entry.action];
        expect({ scope: entry.scope, keys: entry.keys, label: entry.label }).toEqual({
          scope: def.scope,
          keys: def.keys,
          label: def.label,
        });
        return entry.action.startsWith(`${entry.scope}.`);
      }),
      { numRuns: 200 },
    );
  });

  it("INV-KEY-02: keybindsForScope partitions the entries by scope and keeps their order", () => {
    const parts = SCOPES.map((s) => keybindsForScope(s));
    expect(parts.flat().length).toBe(KEYBIND_ENTRIES.length);
    for (const [i, scope] of SCOPES.entries()) {
      const part = parts[i] ?? [];
      expect(part.every((e) => e.scope === scope)).toBe(true);
      expect(part.map((e) => KEYBIND_ENTRIES.indexOf(e))).toEqual(
        part.map((e) => KEYBIND_ENTRIES.indexOf(e)).toSorted((a, b) => a - b),
      );
    }
    fc.assert(
      fc.property(
        fc.constantFrom(...KEYBIND_ENTRIES),
        fc.constantFrom(...KEYBIND_ENTRIES),
        (entry, other) => {
          for (const scope of SCOPES)
            expect(keybindsForScope(scope).includes(entry)).toBe(scope === entry.scope);
          if (other.scope !== entry.scope) return;
          const part = keybindsForScope(entry.scope);
          expect(Math.sign(part.indexOf(entry) - part.indexOf(other))).toBe(
            Math.sign(KEYBIND_ENTRIES.indexOf(entry) - KEYBIND_ENTRIES.indexOf(other)),
          );
        },
      ),
      { numRuns: 300 },
    );
  });

  it("INV-KEY-03: every listed combo triggers its own action in its scope: no binding is shadowed", () => {
    for (const { entry, combo } of ALL_COMBOS) {
      const scopes: readonly KeybindScope[] = entry.scope === "global" ? SCOPES : [entry.scope];
      for (const scope of scopes) {
        for (const mod of ["meta", "ctrl"] as const) {
          expect({ combo, scope, hit: matchKeybind(canonicalInput(combo, mod), scope) }).toEqual({
            combo,
            scope,
            hit: entry.action,
          });
        }
      }
    }
    fc.assert(
      fc.property(
        fc
          .constantFrom(...ALL_COMBOS)
          .chain(({ entry, combo }) =>
            fc.tuple(
              fc.constant(entry),
              fc.constant(combo),
              entry.scope === "global" ? scopeArb : fc.constant(entry.scope),
              fc.constantFrom("meta" as const, "ctrl" as const),
            ),
          ),
        ([entry, combo, scope, mod]) => {
          expect(matchKeybind(canonicalInput(combo, mod), scope)).toBe(entry.action);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("INV-KEY-04: Mod means Meta or Ctrl: swapping them never changes whether a combo matches", () => {
    fc.assert(
      fc.property(fc.constantFrom(...ALL_COMBOS.map((c) => c.combo)), inputArb, (combo, input) => {
        const mod = input.metaKey || input.ctrlKey;
        const asMeta = { ...input, metaKey: mod, ctrlKey: false };
        const asCtrl = { ...input, metaKey: false, ctrlKey: mod };
        expect(comboMatches(combo, asMeta)).toBe(comboMatches(combo, input));
        expect(comboMatches(combo, asCtrl)).toBe(comboMatches(combo, input));
      }),
      { numRuns: 500 },
    );
  });

  it("INV-KEY-05: a resolved action always belongs to the active scope or to global", () => {
    fc.assert(
      fc.property(inputArb, scopeArb, (input, scope) => {
        const action = matchKeybind(input, scope);
        const allowed = scope === null || scope === "global" ? ["global"] : [scope, "global"];
        expect(action === null || allowed.includes(KEYBIND_CATALOG[action].scope)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it("INV-KEY-06: a media scope answers with its own binding when it has one, and with the global answer otherwise", () => {
    fc.assert(
      fc.property(inputArb, fc.constantFrom<KeybindScope>("image", "video"), (input, scope) => {
        const own = KEYBIND_ENTRIES.find(
          (e) => e.scope === scope && e.keys.some((c) => comboMatches(c, input)),
        );
        expect(matchKeybind(input, scope)).toBe(own?.action ?? matchKeybind(input, "global"));
      }),
      { numRuns: 500 },
    );
  });

  it("INV-KEY-07: letter combos ignore the key's case but require Shift to match exactly", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz"),
        modifierArb,
        fc.boolean(),
        fc.boolean(),
        (letter, mods, upper, shift) => {
          const combo = [...mods, letter].join("+");
          const parsed = parseKeyCombo(combo);
          const input = {
            key: upper ? letter.toUpperCase() : letter,
            metaKey: parsed.mod,
            ctrlKey: false,
            shiftKey: shift,
            altKey: parsed.alt,
          };
          expect(comboMatches(combo, input)).toBe(shift === parsed.shift);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("INV-KEY-08: printable punctuation and digits ignore Shift; Space and named keys require it to match", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "?",
          "+",
          "=",
          "-",
          "[",
          "]",
          "0",
          "1",
          "9",
          " ",
          "Enter",
          "Escape",
          "ArrowLeft",
          "Backspace",
        ),
        fc.boolean(),
        fc.boolean(),
        (key, comboShift, inputShift) => {
          const combo = `${comboShift ? "Shift+" : ""}${key === " " ? "Space" : key}`;
          const input = {
            key,
            metaKey: false,
            ctrlKey: false,
            shiftKey: inputShift,
            altKey: false,
          };
          const printable = key.length === 1 && key !== " ";
          expect(comboMatches(combo, input)).toBe(printable || comboShift === inputShift);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("INV-KEY-09: Mod and Alt are strict: a press with an unlisted Mod or Alt never matches, nor one missing them", () => {
    fc.assert(
      fc.property(fc.constantFrom(...ALL_COMBOS.map((c) => c.combo)), inputArb, (combo, input) => {
        const parsed = parseKeyCombo(combo);
        const mod = input.metaKey || input.ctrlKey;
        expect(
          !comboMatches(combo, input) || (parsed.mod === mod && parsed.alt === input.altKey),
        ).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it("INV-KEY-10: modifier order in a combo string does not matter, and parse reads back what was written", () => {
    fc.assert(
      fc.property(
        modifierArb.chain((mods) =>
          fc.tuple(fc.constant(mods), fc.shuffledSubarray(mods, { minLength: mods.length })),
        ),
        fc.oneof(
          fc.constantFrom("Space", "+", "?", "Enter", "ArrowUp", "0"),
          fc.constantFrom(..."azAZ"),
        ),
        ([mods, shuffled], key) => {
          const a = parseKeyCombo([...mods, key].join("+"));
          const b = parseKeyCombo([...shuffled, key].join("+"));
          expect(a).toEqual(b);
          expect(a).toEqual({
            key: key === "Space" ? " " : key,
            mod: mods.includes("Mod"),
            shift: mods.includes("Shift"),
            alt: mods.includes("Alt"),
          });
        },
      ),
      { numRuns: 300 },
    );
  });

  it("INV-KEY-11: the shortcut sheet never shows two different catalog combos the same way", () => {
    for (const platform of ["mac", "other"] as const) {
      const shown = new Map<string, KeyCombo>();
      for (const { combo } of ALL_COMBOS) {
        const label = formatKeyCombo(combo, platform).join(" ");
        const seen = shown.get(label);
        expect(seen === undefined || seen === combo).toBe(true);
        shown.set(label, combo);
      }
    }
    const comboArb = fc.constantFrom(...ALL_COMBOS.map((c) => c.combo));
    fc.assert(
      fc.property(
        comboArb,
        comboArb,
        fc.constantFrom("mac" as const, "other" as const),
        (a, b, platform) => {
          const same =
            formatKeyCombo(a, platform).join(" ") === formatKeyCombo(b, platform).join(" ");
          expect(!same || a === b).toBe(true);
        },
      ),
      { numRuns: 1000 },
    );
  });

  it("INV-KEY-12: a formatted combo is its modifiers in Mod, Alt, Shift order followed by one non-empty key label", () => {
    fc.assert(
      fc.property(
        modifierArb,
        fc.oneof(
          fc.constantFrom("Space", "+", "?", "Enter", "ArrowUp", "Escape"),
          fc.constantFrom(..."az09"),
        ),
        fc.constantFrom("mac" as const, "other" as const),
        (mods, key, platform) => {
          const tokens = formatKeyCombo([...mods, key].join("+"), platform);
          const symbols =
            platform === "mac"
              ? { Mod: "⌘", Alt: "⌥", Shift: "⇧" }
              : { Mod: "Ctrl", Alt: "Alt", Shift: "Shift" };
          const expected = (["Mod", "Alt", "Shift"] as const)
            .filter((m) => mods.includes(m))
            .map((m) => symbols[m]);
          expect(tokens.slice(0, -1)).toEqual(expected);
          expect((tokens.at(-1) ?? "").length).toBeGreaterThan(0);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("INV-KEY-14: no key press can match two actions of the same scope, so declaration order never decides", () => {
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
    const pressArb = fc.oneof(
      inputArb,
      fc.constantFrom(
        ...ALL_COMBOS.flatMap(({ combo }) => variants(canonicalInput(combo, "ctrl"))),
      ),
    );
    fc.assert(
      fc.property(pressArb, fc.constantFrom(...SCOPES), (press, scope) => {
        const hits = keybindsForScope(scope).filter((e) =>
          e.keys.some((c) => comboMatches(c, press)),
        );
        expect(hits.length).toBeLessThanOrEqual(1);
      }),
      { numRuns: 1000 },
    );
  });

  it("INV-KEY-13: matching is total: any key event in any scope resolves without throwing", () => {
    fc.assert(
      fc.property(inputArb, scopeArb, (input, scope) => {
        const action = matchKeybind(input, scope);
        expect(action === null || Object.hasOwn(KEYBIND_CATALOG, action)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });
});
