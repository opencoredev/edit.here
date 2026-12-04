/** Which fixture sets make-format-fixtures.mjs rebuilds. */
export type FixtureSet = "main" | "holdout" | "all";

export type FixtureArgs =
  | { readonly kind: "ok"; readonly set: FixtureSet }
  | { readonly kind: "invalid"; readonly message: string };

/** Parses the generator's arguments (without node and the script path). */
export declare function parseFixtureArgs(args: readonly string[]): FixtureArgs;
