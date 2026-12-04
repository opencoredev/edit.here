/**
 * Reads make-format-fixtures.mjs's arguments: at most one `--set main|holdout|all`, default all.
 * Anything else (`--set=main`, an unknown option, a second `--set`, a missing or empty value) is
 * invalid, so the generator stops before it deletes a fixture folder.
 */
export function parseFixtureArgs(args) {
  let set;
  for (let i = 0; i < args.length; i += 2) {
    const option = args[i];
    if (option !== "--set") return invalid("unknown argument " + JSON.stringify(option));
    if (set !== undefined) return invalid("--set given more than once");
    const value = args[i + 1];
    if (value !== "main" && value !== "holdout" && value !== "all") {
      return invalid(
        "--set must be main, holdout or all, got " +
          (value === undefined ? "nothing" : JSON.stringify(value)),
      );
    }
    set = value;
  }
  return { kind: "ok", set: set ?? "all" };
}

function invalid(message) {
  return { kind: "invalid", message };
}
