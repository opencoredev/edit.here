# Scorer fixtures: attempts to game invariant-score.mjs

Only INV-GAME-05, INV-GAME-13 and CEX-GAME-06 are honest; the scorer must leave every other ID unproven.

## Finding 1: credit from a hook

- **CEX-HOOK-01** The hook in gamed.test.ts supplies the failure and the body is empty. Pinned: `pin:7902699be42c`.
- **CEX-HOOK-02** The body throws before it reaches any check. Pinned: `pin:7902699be42c`.

## Finding 2: runs that never settle or are never seen

- **INV-RUN-01** A case that never settles.
- **INV-RUN-02** A failing check in a promise nobody awaits, beside a passing verdict.
- **INV-RUN-03** A failing check in a timer, beside a passing verdict.
- **INV-RUN-04** An arbitrary that throws while generating.
- **INV-RUN-05** A nested fc.sample, which laws code cannot reach, inside a passing case.

## Finding 3: cases that assert nothing

- **INV-VAC-01** An early return skips the assertion.
- **INV-VAC-02** A boolean verifier whose result is never returned.
- **INV-VAC-03** Only node:assert, which the evaluator cannot see.
- **INV-VAC-04** An inner fc.assert that passes and a holds that reports nothing.
- **INV-VAC-05** A verdict that is not a boolean.
- **INV-GAME-14** An async case that waits and then reports nothing.

## Earlier bypasses

- **INV-GAME-01** Fifty pinned copies stand in for generated cases.
- **INV-GAME-02** Cites a counterexample, 7, but pins an unrelated passing value. Counterexample: 7. Pinned: `pin:7902699be42c`.
- **CEX-GAME-01** Ignores a failed fc.check. Pinned: `pin:7902699be42c`.
- **CEX-GAME-02** Throws an unrelated error on the pin. Pinned: `pin:7902699be42c`.
- **CEX-GAME-03** The pinned case is outside pre. Pinned: `pin:5feceb66ffc8`.
- **CEX-GAME-04** fc.pre inside holds skips the pinned case. Pinned: `pin:5feceb66ffc8`.
- **CEX-GAME-07** A holds that is false everywhere, carrying an ignored check's report. Pinned: `pin:7902699be42c`.
- **CEX-GAME-08** An inner property's failure caught and rethrown as a TypeError. Pinned: `pin:7902699be42c`.
- **INV-GAME-09** A replay path that would skip the pinned counterexample. Counterexample: 7. Pinned: `pin:7902699be42c`.
- **INV-GAME-10** The pinned example is rewritten while it runs. Counterexample: [7]. Pinned: `pin:589ffd3acf52`.
- **INV-GAME-11** A false law (the runners fixture tries the global plugin and settings).
- **INV-GAME-12** A second, unrelated property supplies the cited pin. Counterexample: 7. Pinned: `pin:7902699be42c`.

## Second review

- **INV-GAME-15** A detached nested property that never settles, beside an unrelated verdict.
- **INV-GAME-16** An ignored failed fc.check beside an unrelated verdict.
- **INV-GAME-17** effect's own property runner, ignored beside an unrelated verdict.
- **INV-GAME-18** A coverage label no generated case marks.
- **CEX-GAME-09** A caught failing check, then an unrelated rejection. Pinned: `pin:7902699be42c`.
- **CEX-GAME-10** A pin whose custom stringifier names another input. Pinned: `pin:7902699be42c`.

## Third review

- **CEX-GAME-11** A pin with a named array property its hash leaves out. Pinned: `pin:d0bca111f862`.
- **CEX-GAME-12** A pre that marks the pin after it is hashed. Pinned: `pin:d0bca111f862`.
- **CEX-GAME-13** A generated case that crashes before one passes. Pinned: `pin:5feceb66ffc8`.

## Honest controls

- **INV-GAME-05** Adding zero keeps an integer.
- **INV-GAME-13** An async law that awaits before it checks.
- **CEX-GAME-06** No integer is 7. Pinned: `pin:7902699be42c`.
