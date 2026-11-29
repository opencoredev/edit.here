# Core invariants

Each entry names a property of `packages/core` that the code relies on without stating it. An
`INV` entry is checked by a passing property test (fast-check) or an exhaustive model check. A
`CEX` entry is a property the code is expected to keep but does not: its test reproduces the
smallest counterexample found and is marked `it.fails`, so it passes while the bug stands and
turns red once the behavior is fixed (then flip it to an `INV`).

Score: `node packages/core/scripts/invariant-score.mjs` counts the documented IDs whose tests pass.
