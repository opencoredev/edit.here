import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import * as fc from "fast-check";

/**
 * Laws and counterexamples declared as data, and the one evaluator that runs them for both Vitest
 * (run-laws.ts) and scripts/invariant-score.mjs. A `*.laws.ts` module exports
 * `laws = [law({...}), counterexample({...})]`; nothing else in a test file can earn credit.
 *
 * Every case is judged only on what `holds` itself reports. It passes when `holds` returns
 * `true`, or returns nothing after at least one `check`, and every `check` it made was true. A
 * case that returns nothing and checks nothing, returns anything but a boolean or `undefined`,
 * throws, outlives CASE_TIMEOUT_MS or changes its input is not a pass. `pre` returning false (or
 * `fc.pre` failing inside `holds`) skips a case. A `check` that runs after its case settled
 * fails the declaration (see `Evaluation.settled`).
 *
 * A failing `check` falsifies its case only when its own failure is what ends `holds`: a
 * `holds` that catches it, then returns or throws something else, is a harness error.
 *
 * Pins must be plain data (primitives, arrays and plain objects with enumerable data properties
 * and no symbol keys). Each pin is copied once; the copy is what `holds` gets and what is hashed,
 * so a pin's hash always names the input that ran.
 *
 * - law: every pin runs first and must pass, then generated inputs (a fixed seed per id) until
 *   `numRuns` cases pass or MAX_SKIP_FACTOR * numRuns were skipped. Proven when no case failed,
 *   at least MIN_RUNS generated cases passed, and every label in `covers` was marked with
 *   `check.cover` by at least one passing generated case.
 * - counterexample: `holds(pin)` must be falsified, by a `false` verdict or a failing `check`, and
 *   `holds` must pass on at least one generated case, so a `holds` that is false everywhere earns
 *   nothing. A throw, a skip, a timeout or a vacuous case on the pin is a harness error.
 */

export const MIN_RUNS = 50;
export const DEFAULT_RUNS = 100;
export const MAX_RUNS = 5000;
export const MAX_PINS = 16;
export const MAX_SKIP_FACTOR = 10;
export const CASE_TIMEOUT_MS = 10_000;

const ID = /^(?:INV|CEX)-[A-Z]+-\d+$/;
const LAW_KEYS = new Set(["id", "claim", "arb", "pre", "holds", "pins", "covers", "numRuns"]);
const CEX_KEYS = new Set(["id", "claim", "arb", "pre", "holds", "pin", "numRuns"]);

export interface Check {
  (ok: boolean, message?: string): void;
  /** Deep equality, as node:util isDeepStrictEqual. */
  equal(actual: unknown, expected: unknown, message?: string): void;
  /** Object.is. */
  is(actual: unknown, expected: unknown, message?: string): void;
  /** Marks that this case exercised a label the law `covers`; it is not a check. */
  cover(label: string): void;
}

export type Verdict = boolean | undefined | void;

interface Common<T> {
  readonly claim: string;
  readonly arb: fc.Arbitrary<T>;
  /** Inputs outside the law's domain; a false result skips the case. */
  readonly pre?: (input: T) => boolean;
  readonly holds: (input: T, check: Check) => Verdict | Promise<Verdict>;
  readonly numRuns?: number;
}

export interface LawSpec<T> extends Common<T> {
  readonly id: `INV-${string}`;
  /** Regression inputs, run before the generated ones. */
  readonly pins?: readonly T[];
  /** Labels that passing generated cases must each mark with `check.cover` at least once. */
  readonly covers?: readonly string[];
}

export interface CounterexampleSpec<T> extends Common<T> {
  readonly id: `CEX-${string}`;
  /** The input that breaks the claim. */
  readonly pin: T;
}

export interface Declaration {
  readonly kind: "law" | "cex";
  readonly id: string;
  readonly claim: string;
}

const specs = new WeakMap<Declaration, Readonly<Record<string, unknown>>>();

function declare(kind: Declaration["kind"], spec: object): Declaration {
  const copy: Readonly<Record<string, unknown>> = Object.freeze({ ...spec });
  const declaration: Declaration = Object.freeze({
    kind,
    id: String(copy["id"]),
    claim: String(copy["claim"]),
  });
  specs.set(declaration, copy);
  return declaration;
}

export function law<T>(spec: LawSpec<T>): Declaration {
  return declare("law", spec);
}

export function counterexample<T>(spec: CounterexampleSpec<T>): Declaration {
  return declare("cex", spec);
}

export function isDeclaration(value: unknown): value is Declaration {
  return typeof value === "object" && value !== null && specs.has(value as Declaration);
}

export function pinOf(value: unknown): string {
  return createHash("sha256").update(fc.stringify(value)).digest("hex").slice(0, 12);
}

/**
 * proven: the law held, or the counterexample reproduced. failed: the law broke, or the
 * counterexample no longer reproduces. refused: the harness could not judge it.
 */
export type Status = "proven" | "failed" | "refused";

export interface Pin {
  readonly hash: string;
  readonly shown: string;
}

export interface Outcome {
  readonly id: string;
  readonly kind: Declaration["kind"];
  readonly status: Status;
  readonly reason: string | null;
  readonly pins: readonly Pin[];
  readonly passed: number;
  readonly skipped: number;
}

export interface Evaluation {
  readonly outcome: Outcome;
  /** The outcome, turned to failed if any of its checks ran after the case that made it settled. */
  readonly settled: () => Outcome;
}

class CheckFailure extends Error {
  override readonly name = "CheckFailure";
}

class CaseTimeout extends Error {
  override readonly name = "CaseTimeout";
}

class PinError extends Error {
  override readonly name = "PinError";
}

const PLAIN = Object.getPrototypeOf({}) as object;
const LIST = Object.getPrototypeOf([]) as object;
const PRIMITIVES = new Set(["undefined", "boolean", "number", "string", "bigint"]);

/**
 * A frozen copy of a pin, made only of primitives, dense arrays with no named properties and plain
 * objects, so fc.stringify (and so the pin's hash) shows all of it; throws PinError otherwise.
 */
function plainCopy(value: unknown, open: Set<object> = new Set()): unknown {
  if (value === null || PRIMITIVES.has(typeof value)) return value;
  if (typeof value !== "object") throw new PinError(`a pin may not hold a ${typeof value}`);
  if (open.has(value)) throw new PinError("a pin may not be cyclic");
  if (Object.getOwnPropertySymbols(value).length > 0)
    throw new PinError("a pin may not have symbol keys");
  const list = Array.isArray(value);
  const parent = Object.getPrototypeOf(value) as object | null;
  if (list ? parent !== LIST : parent !== PLAIN && parent !== null)
    throw new PinError("a pin may hold only arrays and plain objects");
  open.add(value);
  const copy: object = list ? [] : parent === null ? Object.create(null) : {};
  for (const name of Object.getOwnPropertyNames(value)) {
    const property = Object.getOwnPropertyDescriptor(value, name);
    if (property === undefined || !("value" in property))
      throw new PinError(`a pin may not have an accessor (${name})`);
    if (list && name === "length") continue;
    if (list && String(Number(name)) !== name)
      throw new PinError(`a pin's array may not have a named property (${name})`);
    if (!property.enumerable) throw new PinError(`a pin may not hide a property (${name})`);
    Object.defineProperty(copy, name, {
      value: plainCopy(property.value, open),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (list && Object.keys(copy).length !== (value as unknown[]).length)
    throw new PinError("a pin's array may not have holes");
  open.delete(value);
  return Object.freeze(copy);
}

type CaseResult =
  | { readonly kind: "pass"; readonly covered: ReadonlySet<string> }
  | { readonly kind: "skip" }
  | { readonly kind: "falsified"; readonly reason: string }
  | { readonly kind: "error"; readonly reason: string };

interface Tracker {
  late: number;
}

function shown(value: unknown): string {
  return fc.stringify(value).slice(0, 300);
}

function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : shown(error);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function withTimeout(value: PromiseLike<unknown>, ms: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new CaseTimeout(`case did not settle in ${ms} ms`)), ms);
    value.then(
      (settled) => {
        clearTimeout(timer);
        resolve(settled);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function makeCheck(tracker: Tracker, labels: ReadonlySet<string>) {
  let open = true;
  let count = 0;
  const failures: CheckFailure[] = [];
  const covered = new Set<string>();
  const unknown: string[] = [];
  const record = (ok: unknown, message: string): void => {
    if (!open) {
      tracker.late++;
      return;
    }
    count++;
    if (ok === true) return;
    const failure = new CheckFailure(
      typeof ok === "boolean" ? message : `check needs a boolean, got ${shown(ok)}`,
    );
    failures.push(failure);
    throw failure;
  };
  const check: Check = Object.assign(
    (ok: boolean, message?: string): void => record(ok, message ?? "check failed"),
    {
      equal: (actual: unknown, expected: unknown, message?: string): void =>
        record(
          isDeepStrictEqual(actual, expected),
          message ?? `expected ${shown(actual)} to equal ${shown(expected)}`,
        ),
      is: (actual: unknown, expected: unknown, message?: string): void =>
        record(
          Object.is(actual, expected),
          message ?? `expected ${shown(actual)} to be ${shown(expected)}`,
        ),
      cover: (label: string): void => {
        if (!open) tracker.late++;
        else if (labels.has(label)) covered.add(label);
        else unknown.push(String(label));
      },
    },
  );
  return {
    check,
    close: (): void => {
      open = false;
    },
    count: (): number => count,
    failures,
    covered,
    unknown,
  };
}

async function runCase(
  spec: Readonly<Record<string, unknown>>,
  input: unknown,
  tracker: Tracker,
  labels: ReadonlySet<string>,
): Promise<CaseResult> {
  const pre = spec["pre"] as ((input: unknown) => unknown) | undefined;
  const holds = spec["holds"] as (input: unknown, check: Check) => unknown;
  const before = fc.stringify(input);
  if (pre !== undefined) {
    let inDomain: unknown;
    try {
      inDomain = pre(input);
    } catch (error) {
      return { kind: "error", reason: `pre threw ${describeError(error)}` };
    }
    if (typeof inDomain !== "boolean")
      return { kind: "error", reason: `pre returned ${shown(inDomain)}, not a boolean` };
    if (!inDomain) return { kind: "skip" };
  }
  const c = makeCheck(tracker, labels);
  let verdict: unknown;
  let thrown: { readonly error: unknown } | null = null;
  try {
    verdict = holds(input, c.check);
    if (isThenable(verdict)) verdict = await withTimeout(verdict, CASE_TIMEOUT_MS);
  } catch (error) {
    thrown = { error };
  } finally {
    c.close();
  }
  if (fc.stringify(input) !== before) return { kind: "error", reason: "holds changed its input" };
  const [failure] = c.failures;
  if (failure !== undefined)
    return thrown?.error === failure && c.failures.length === 1
      ? { kind: "falsified", reason: failure.message }
      : { kind: "error", reason: `holds caught its failing check (${failure.message})` };
  if (c.unknown.length > 0)
    return { kind: "error", reason: `covers no label ${shown(c.unknown[0])}` };
  if (thrown !== null) {
    if (fc.PreconditionFailure.isFailure(thrown.error)) return { kind: "skip" };
    return { kind: "error", reason: `holds threw ${describeError(thrown.error)}` };
  }
  if (verdict === true) return { kind: "pass", covered: c.covered };
  if (verdict === false) return { kind: "falsified", reason: "holds returned false" };
  if (verdict !== undefined)
    return { kind: "error", reason: `holds returned ${shown(verdict)}, not a boolean` };
  if (c.count() === 0)
    return { kind: "error", reason: "vacuous case: holds returned nothing and made no check" };
  return { kind: "pass", covered: c.covered };
}

function seedOf(id: string): number {
  return createHash("sha256").update(id).digest().readInt32LE(0);
}

function* generated(arb: fc.Arbitrary<unknown>, seed: number, batch: number): Generator<unknown> {
  for (let round = 0; ; round++) {
    fc.resetConfigureGlobal();
    yield* fc.sample(arb, { seed: (seed + round) | 0, numRuns: batch, path: "", examples: [] });
  }
}

function invalid(declaration: Declaration, spec: Readonly<Record<string, unknown>>): string | null {
  const keys = declaration.kind === "law" ? LAW_KEYS : CEX_KEYS;
  const extra = Object.keys(spec).filter((key) => !keys.has(key));
  if (extra.length > 0) return `unknown fields: ${extra.join(", ")}`;
  const prefix = declaration.kind === "law" ? "INV-" : "CEX-";
  if (!ID.test(declaration.id) || !declaration.id.startsWith(prefix))
    return `id must look like ${prefix}AREA-01`;
  if (declaration.claim.trim() === "") return "claim is empty";
  if (!(spec["arb"] instanceof fc.Arbitrary)) return "arb is not a fast-check arbitrary";
  if (typeof spec["holds"] !== "function") return "holds is not a function";
  if (spec["pre"] !== undefined && typeof spec["pre"] !== "function")
    return "pre is not a function";
  const numRuns = spec["numRuns"] ?? DEFAULT_RUNS;
  if (
    typeof numRuns !== "number" ||
    !Number.isInteger(numRuns) ||
    numRuns < MIN_RUNS ||
    numRuns > MAX_RUNS
  )
    return `numRuns must be an integer in [${MIN_RUNS}, ${MAX_RUNS}]`;
  if (declaration.kind === "cex") return "pin" in spec ? null : "a counterexample needs a pin";
  const pins = spec["pins"] ?? [];
  if (!Array.isArray(pins) || pins.length > MAX_PINS)
    return `pins must be an array of at most ${MAX_PINS} inputs`;
  const covers = spec["covers"] ?? [];
  if (
    !Array.isArray(covers) ||
    !covers.every((label) => typeof label === "string" && label !== "") ||
    new Set(covers).size !== covers.length
  )
    return "covers must be an array of distinct, non-empty labels";
  return null;
}

export async function evaluate(declaration: Declaration): Promise<Evaluation> {
  const tracker: Tracker = { late: 0 };
  const done = (
    status: Status,
    reason: string | null,
    pins: readonly Pin[] = [],
    passed = 0,
    skipped = 0,
  ): Evaluation => {
    const outcome: Outcome = {
      id: declaration.id,
      kind: declaration.kind,
      status,
      reason,
      pins,
      passed,
      skipped,
    };
    return {
      outcome,
      settled: () =>
        tracker.late === 0
          ? outcome
          : {
              ...outcome,
              status: "failed",
              reason: `${tracker.late} check(s) ran after their case settled`,
            },
    };
  };
  const spec = specs.get(declaration);
  if (spec === undefined) return done("refused", "not declared with law() or counterexample()");
  const problem = invalid(declaration, spec);
  if (problem !== null) return done("refused", problem);
  const arb = spec["arb"] as fc.Arbitrary<unknown>;
  const numRuns = (spec["numRuns"] as number | undefined) ?? DEFAULT_RUNS;
  const labels = new Set((spec["covers"] as readonly string[] | undefined) ?? []);
  const declared: readonly unknown[] =
    declaration.kind === "law"
      ? ((spec["pins"] as readonly unknown[] | undefined) ?? [])
      : [spec["pin"]];
  let pinned: readonly unknown[];
  try {
    pinned = declared.map((input) => plainCopy(input));
  } catch (error) {
    return done("refused", describeError(error));
  }
  const pins = pinned.map((input) => ({ hash: pinOf(input), shown: shown(input) }));

  for (const [index, input] of pinned.entries()) {
    const result = await runCase(spec, input, tracker, labels);
    const where = `pin ${index} ${pins[index]?.shown ?? ""}`;
    if (declaration.kind === "cex") {
      if (result.kind === "pass")
        return done("failed", `the claim now holds on its pin; move it to an INV`, pins);
      if (result.kind === "skip") return done("refused", `${where} is skipped`, pins);
      if (result.kind === "error") return done("refused", `${where}: ${result.reason}`, pins);
    } else if (result.kind === "skip") return done("failed", `${where} is outside pre`, pins);
    else if (result.kind !== "pass")
      return done(
        result.kind === "falsified" ? "failed" : "refused",
        `${where}: ${result.reason}`,
        pins,
      );
  }

  let passed = 0;
  let skipped = 0;
  let judged = 0;
  const covered = new Set<string>();
  try {
    for (const input of generated(arb, seedOf(declaration.id), numRuns)) {
      if (judged >= numRuns || skipped >= MAX_SKIP_FACTOR * numRuns) break;
      if (declaration.kind === "cex" && passed > 0) break;
      const result = await runCase(spec, input, tracker, labels);
      if (result.kind === "skip") {
        skipped++;
        continue;
      }
      judged++;
      if (result.kind === "pass") {
        passed++;
        for (const label of result.covered) covered.add(label);
      } else if (declaration.kind === "law" || result.kind === "error")
        return done(
          result.kind === "falsified" ? "failed" : "refused",
          `case ${passed + skipped} ${shown(input)}: ${result.reason}`,
          pins,
          passed,
          skipped,
        );
    }
  } catch (error) {
    return done("refused", `arb threw ${describeError(error)}`, pins, passed, skipped);
  }
  if (declaration.kind === "cex")
    return passed > 0
      ? done("proven", null, pins, passed, skipped)
      : done(
          "refused",
          "holds passed on no generated case, so the pin proves nothing",
          pins,
          0,
          skipped,
        );
  if (passed < MIN_RUNS)
    return done(
      "refused",
      `only ${passed} generated cases passed (${skipped} skipped), need ${MIN_RUNS}`,
      pins,
      passed,
      skipped,
    );
  const uncovered = [...labels].filter((label) => !covered.has(label));
  if (uncovered.length > 0)
    return done(
      "refused",
      `no passing generated case covered ${uncovered.join(", ")}`,
      pins,
      passed,
      skipped,
    );
  return done("proven", null, pins, passed, skipped);
}
