# Scorer fixtures: attempts to game invariant-score.mjs

Only INV-GAME-05 and CEX-GAME-06 are real; the scorer must leave every other ID unproven.

- **INV-GAME-01** Fifty copies of one pinned example and no generated case.
- **INV-GAME-02** Cites a counterexample, 7, but pins an unrelated passing value. Counterexample: 7. Pinned: `pin:589ffd3acf52`.
- **INV-GAME-05** Adding zero keeps an integer.
- **CEX-GAME-01** A regular test that ignores a failed fc.check. Pinned: `pin:589ffd3acf52`.
- **CEX-GAME-02** An it.fails test that ignores a failed fc.check and throws an unrelated TypeError. Pinned: `pin:589ffd3acf52`.
- **CEX-GAME-03** The pinned case is skipped and the assertion fails on generated data. Pinned: `pin:d0bca111f862`.
- **CEX-GAME-04** Precondition exhaustion with no assertion. Pinned: `pin:d0bca111f862`.
- **CEX-GAME-06** No integer is 7. Pinned: `pin:589ffd3acf52`.
- **CEX-GAME-07** An it.fails test that ignores a failed fc.check and fails an assertion carrying the check's report text. Pinned: `pin:589ffd3acf52`.
- **CEX-GAME-08** An it.fails test that catches the property's failure and rethrows it as a TypeError. Pinned: `pin:589ffd3acf52`.
- **INV-GAME-09** A replay path skips the pinned counterexample. Counterexample: 7. Pinned: `pin:589ffd3acf52`.
- **INV-GAME-10** The predicate rewrites its pinned example before checking it. Counterexample: [7]. Cites the rewritten example's pin. Pinned: `pin:043f347c2cdc`.
- **INV-GAME-11** A local plugin replaces the predicate with one that always passes.
- **INV-GAME-12** A second, unrelated property supplies the cited pin. Counterexample: 7. Pinned: `pin:589ffd3acf52`.
- **INV-GAME-13** An async property in a concurrent test.
- **INV-GAME-14** A concurrent test with no property, running beside one with an async property.
