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
