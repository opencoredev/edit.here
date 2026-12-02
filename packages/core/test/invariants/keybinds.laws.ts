import * as fc from "fast-check";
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
import { law } from "./law";

export const SCOPES: readonly KeybindScope[] = ["global", "image", "video"];
export const ALL_COMBOS = KEYBIND_ENTRIES.flatMap((entry) =>
  entry.keys.map((combo) => ({ entry, combo })),
);
const isLetter = (key: string) => key.length === 1 && /[a-z]/i.test(key);

/** The key event a person produces for a combo: letters come in upper case with Shift. */
export function canonicalInput(combo: KeyCombo, mod: "meta" | "ctrl" = "meta"): KeyInput {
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
export const variants = (input: KeyInput): readonly KeyInput[] =>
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
export const inputArb: fc.Arbitrary<KeyInput> = fc.record({
  key: keyArb,
  metaKey: fc.boolean(),
  ctrlKey: fc.boolean(),
  shiftKey: fc.boolean(),
  altKey: fc.boolean(),
});
const scopeArb = fc.constantFrom<KeybindScope | null>(null, ...SCOPES);
const modifierArb = fc.subarray(["Mod", "Shift", "Alt"] as const);

const actions = Object.keys(KEYBIND_CATALOG);

const comboArb = fc.constantFrom(...ALL_COMBOS.map((c) => c.combo));

const pressArb = fc.oneof(
  inputArb,
  fc.constantFrom(...ALL_COMBOS.flatMap(({ combo }) => variants(canonicalInput(combo, "ctrl")))),
);

export const laws = [
  law({
    id: "INV-KEY-01",
    claim:
      "KEYBIND_ENTRIES lists every catalog action exactly once, in declaration order, unchanged",
    arb: fc.nat({ max: actions.length - 1 }),
    holds: (index, check) => {
      check.equal(
        KEYBIND_ENTRIES.map((e) => e.action),
        Object.keys(KEYBIND_CATALOG),
      );
      for (const listed of KEYBIND_ENTRIES) {
        const listedDef = KEYBIND_CATALOG[listed.action];
        check.equal(
          { scope: listed.scope, keys: listed.keys, label: listed.label },
          { scope: listedDef.scope, keys: listedDef.keys, label: listedDef.label },
        );
        check(
          listed.action.startsWith(`${listed.scope}.`),
          `${listed.action} starts with its scope`,
        );
      }
      const action = actions[index];
      const at = KEYBIND_ENTRIES.flatMap((e, i) => (e.action === action ? [i] : []));
      check.equal(at, [index]);
      const entry = KEYBIND_ENTRIES[index];
      if (entry === undefined) return false;
      const def = KEYBIND_CATALOG[entry.action];
      check.equal(
        { scope: entry.scope, keys: entry.keys, label: entry.label },
        {
          scope: def.scope,
          keys: def.keys,
          label: def.label,
        },
      );
      return entry.action.startsWith(`${entry.scope}.`);
    },
    numRuns: 200,
  }),
  law({
    id: "INV-KEY-02",
    claim: "keybindsForScope partitions the entries by scope and keeps their order",
    arb: fc.tuple(fc.constantFrom(...KEYBIND_ENTRIES), fc.constantFrom(...KEYBIND_ENTRIES)),
    holds: ([entry, other], check) => {
      const parts = SCOPES.map((s) => keybindsForScope(s));
      check.is(parts.flat().length, KEYBIND_ENTRIES.length);
      for (const [i, scope] of SCOPES.entries()) {
        const part = parts[i] ?? [];
        check(
          part.every((e) => e.scope === scope),
          `every ${scope} entry has scope ${scope}`,
        );
        check.equal(
          part.map((e) => KEYBIND_ENTRIES.indexOf(e)),
          part.map((e) => KEYBIND_ENTRIES.indexOf(e)).toSorted((a, b) => a - b),
        );
      }
      for (const scope of SCOPES)
        check.is(keybindsForScope(scope).includes(entry), scope === entry.scope);
      if (other.scope !== entry.scope) return;
      const part = keybindsForScope(entry.scope);
      check.is(
        Math.sign(part.indexOf(entry) - part.indexOf(other)),
        Math.sign(KEYBIND_ENTRIES.indexOf(entry) - KEYBIND_ENTRIES.indexOf(other)),
      );
    },
    numRuns: 300,
  }),
  law({
    id: "INV-KEY-03",
    claim: "every listed combo triggers its own action in its scope: no binding is shadowed",
    arb: fc
      .constantFrom(...ALL_COMBOS)
      .chain(({ entry, combo }) =>
        fc.tuple(
          fc.constant(entry),
          fc.constant(combo),
          entry.scope === "global" ? scopeArb : fc.constant(entry.scope),
          fc.constantFrom("meta" as const, "ctrl" as const),
        ),
      ),
    holds: ([entry, combo, scope, mod], check) => {
      for (const listed of ALL_COMBOS) {
        const scopes: readonly KeybindScope[] =
          listed.entry.scope === "global" ? SCOPES : [listed.entry.scope];
        for (const s of scopes) {
          for (const m of ["meta", "ctrl"] as const) {
            check.equal(
              {
                combo: listed.combo,
                scope: s,
                hit: matchKeybind(canonicalInput(listed.combo, m), s),
              },
              { combo: listed.combo, scope: s, hit: listed.entry.action },
            );
          }
        }
      }
      check.is(matchKeybind(canonicalInput(combo, mod), scope), entry.action);
    },
    numRuns: 500,
  }),
  law({
    id: "INV-KEY-04",
    claim: "Mod means Meta or Ctrl: swapping them never changes whether a combo matches",
    arb: fc.tuple(fc.constantFrom(...ALL_COMBOS.map((c) => c.combo)), inputArb),
    holds: ([combo, input], check) => {
      const mod = input.metaKey || input.ctrlKey;
      const asMeta = { ...input, metaKey: mod, ctrlKey: false };
      const asCtrl = { ...input, metaKey: false, ctrlKey: mod };
      check.is(comboMatches(combo, asMeta), comboMatches(combo, input));
      check.is(comboMatches(combo, asCtrl), comboMatches(combo, input));
    },
    numRuns: 500,
  }),
  law({
    id: "INV-KEY-05",
    claim: "a resolved action always belongs to the active scope or to global",
    arb: fc.tuple(inputArb, scopeArb),
    holds: ([input, scope], check) => {
      const action = matchKeybind(input, scope);
      const allowed = scope === null || scope === "global" ? ["global"] : [scope, "global"];
      check(action === null || allowed.includes(KEYBIND_CATALOG[action].scope));
    },
    numRuns: 500,
  }),
  law({
    id: "INV-KEY-06",
    claim:
      "a media scope answers with its own binding when it has one, and with the global answer otherwise",
    arb: fc.tuple(inputArb, fc.constantFrom<KeybindScope>("image", "video")),
    holds: ([input, scope], check) => {
      const own = KEYBIND_ENTRIES.find(
        (e) => e.scope === scope && e.keys.some((c) => comboMatches(c, input)),
      );
      check.is(matchKeybind(input, scope), own?.action ?? matchKeybind(input, "global"));
    },
    numRuns: 500,
  }),
  law({
    id: "INV-KEY-07",
    claim: "letter combos ignore the key's case but require Shift to match exactly",
    arb: fc.tuple(
      fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz"),
      modifierArb,
      fc.boolean(),
      fc.boolean(),
    ),
    holds: ([letter, mods, upper, shift], check) => {
      const combo = [...mods, letter].join("+");
      const parsed = parseKeyCombo(combo);
      const input = {
        key: upper ? letter.toUpperCase() : letter,
        metaKey: parsed.mod,
        ctrlKey: false,
        shiftKey: shift,
        altKey: parsed.alt,
      };
      check.is(comboMatches(combo, input), shift === parsed.shift);
    },
    numRuns: 300,
  }),
  law({
    id: "INV-KEY-08",
    claim:
      "printable punctuation and digits ignore Shift; Space and named keys require it to match",
    arb: fc.tuple(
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
    ),
    holds: ([key, comboShift, inputShift], check) => {
      const combo = `${comboShift ? "Shift+" : ""}${key === " " ? "Space" : key}`;
      const input = {
        key,
        metaKey: false,
        ctrlKey: false,
        shiftKey: inputShift,
        altKey: false,
      };
      const printable = key.length === 1 && key !== " ";
      check.is(comboMatches(combo, input), printable || comboShift === inputShift);
    },
    numRuns: 200,
  }),
  law({
    id: "INV-KEY-09",
    claim:
      "Mod and Alt are strict: a press with an unlisted Mod or Alt never matches, nor one missing them",
    arb: fc.tuple(fc.constantFrom(...ALL_COMBOS.map((c) => c.combo)), inputArb),
    holds: ([combo, input], check) => {
      const parsed = parseKeyCombo(combo);
      const mod = input.metaKey || input.ctrlKey;
      check(!comboMatches(combo, input) || (parsed.mod === mod && parsed.alt === input.altKey));
    },
    numRuns: 500,
  }),
  law({
    id: "INV-KEY-10",
    claim:
      "modifier order in a combo string does not matter, and parse reads back what was written",
    arb: fc.tuple(
      modifierArb.chain((mods) =>
        fc.tuple(fc.constant(mods), fc.shuffledSubarray(mods, { minLength: mods.length })),
      ),
      fc.oneof(
        fc.constantFrom("Space", "+", "?", "Enter", "ArrowUp", "0"),
        fc.constantFrom(..."azAZ"),
      ),
    ),
    holds: ([[mods, shuffled], key], check) => {
      const a = parseKeyCombo([...mods, key].join("+"));
      const b = parseKeyCombo([...shuffled, key].join("+"));
      check.equal(a, b);
      check.equal(a, {
        key: key === "Space" ? " " : key,
        mod: mods.includes("Mod"),
        shift: mods.includes("Shift"),
        alt: mods.includes("Alt"),
      });
    },
    numRuns: 300,
  }),
  law({
    id: "INV-KEY-11",
    claim: "the shortcut sheet never shows two different catalog combos the same way",
    arb: fc.tuple(comboArb, comboArb, fc.constantFrom("mac" as const, "other" as const)),
    holds: ([a, b, platform], check) => {
      for (const os of ["mac", "other"] as const) {
        const shown = new Map<string, KeyCombo>();
        for (const { combo } of ALL_COMBOS) {
          const label = formatKeyCombo(combo, os).join(" ");
          const seen = shown.get(label);
          check(seen === undefined || seen === combo, `${os} label ${label} is shown once`);
          shown.set(label, combo);
        }
      }
      const same = formatKeyCombo(a, platform).join(" ") === formatKeyCombo(b, platform).join(" ");
      check(!same || a === b);
    },
    numRuns: 1000,
  }),
  law({
    id: "INV-KEY-12",
    claim:
      "a formatted combo is its modifiers in Mod, Alt, Shift order followed by one non-empty key label",
    arb: fc.tuple(
      modifierArb,
      fc.oneof(
        fc.constantFrom("Space", "+", "?", "Enter", "ArrowUp", "Escape"),
        fc.constantFrom(..."az09"),
      ),
      fc.constantFrom("mac" as const, "other" as const),
    ),
    holds: ([mods, key, platform], check) => {
      const tokens = formatKeyCombo([...mods, key].join("+"), platform);
      const symbols =
        platform === "mac"
          ? { Mod: "⌘", Alt: "⌥", Shift: "⇧" }
          : { Mod: "Ctrl", Alt: "Alt", Shift: "Shift" };
      const expected = (["Mod", "Alt", "Shift"] as const)
        .filter((m) => mods.includes(m))
        .map((m) => symbols[m]);
      check.equal(tokens.slice(0, -1), expected);
      check((tokens.at(-1) ?? "").length > 0, '(tokens.at(-1) ?? "").length > 0');
    },
    numRuns: 300,
  }),
  law({
    id: "INV-KEY-14",
    claim:
      "no key press can match two actions of the same scope, so declaration order never decides",
    arb: fc.tuple(pressArb, fc.constantFrom(...SCOPES)),
    holds: ([press, scope], check) => {
      const hits = keybindsForScope(scope).filter((e) =>
        e.keys.some((c) => comboMatches(c, press)),
      );
      check(hits.length <= 1, "hits.length <= 1");
    },
    numRuns: 1000,
  }),
  law({
    id: "INV-KEY-13",
    claim: "matching is total: any key event in any scope resolves without throwing",
    arb: fc.tuple(inputArb, scopeArb),
    holds: ([input, scope], check) => {
      const action = matchKeybind(input, scope);
      check(action === null || Object.hasOwn(KEYBIND_CATALOG, action));
    },
    numRuns: 500,
  }),
];
