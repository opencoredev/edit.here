// Runs one *.laws.ts module for invariant-score.mjs, in its own process and outside Vitest, with
// JavaScript's intrinsics frozen (the parent passes --frozen-intrinsics), so a module cannot
// redefine Object.is, Array methods or Promise to change how its cases are judged.
// The parent forks this script with the module's path and then sends a nonce; every message back
// carries it. The module is loaded through Vite's module runner (TypeScript, the same resolution
// as the tests), and an import of vitest or @vitest/* is refused, so no test hook, plugin or
// config can run. The script reports the declared ids, evaluates each declaration once with
// test/invariants/law.ts, and sends the outcomes only when the event loop has drained, so a
// check scheduled to run after its case settled is still seen. Every first-party module in the
// graph (law.ts, the laws, the src they test) is checked as it loads: it may import only pure
// node: builtins and not vitest, and may not name process, globalThis, eval, require, Function,
// Reflect, Proxy, dynamic import, constructor, prototype or __proto__, since the reporting
// channel lives on process, which freezing does not cover. The check is a tripwire for reviewed
// code, not a sandbox. Not meant to be run by hand.
import { isBuiltin } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runnerImport } from "vite";

const core = join(dirname(fileURLToPath(import.meta.url)), "..");
const file = process.argv[2];
const send = process.send?.bind(process);
if (send === undefined || file === undefined) {
  console.error("invariant-score-child: run by invariant-score.mjs");
  process.exit(2);
}
const nonce = await new Promise((resolve) => process.once("message", resolve));
process.channel?.unref();

const ENTRY = "virtual:invariant-score-entry";
const BLOCKED = /^(?:vitest|@vitest\/)/;
const BUILTINS = new Set([
  "node:assert",
  "node:assert/strict",
  "node:buffer",
  "node:crypto",
  "node:path",
  "node:url",
  "node:util",
]);
const SPECIFIER = /\b(?:from|import)\s*["'`]([^"'`]+)["'`]/g;
const COMMENTS = /\/\*[\s\S]*?\*\/|\/\/.*$/gm;
const STRINGS = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g;
const REACHES_OUT =
  /\b(?:process|globalThis|global|eval|require|Function|Reflect|Proxy|import\s*\(|import\.meta)\b|\.constructor\b/;
const PROTO = /\.\s*constructor\b|\[\s*["'`]constructor|__proto__|\bprototype\b/;

function refusal(code) {
  const source = code.replace(COMMENTS, "");
  for (const [, specifier] of source.matchAll(SPECIFIER)) {
    if (BLOCKED.test(specifier))
      return `laws modules run outside Vitest and may not import ${specifier}`;
    if ((specifier.startsWith("node:") || isBuiltin(specifier)) && !BUILTINS.has(specifier))
      return `laws code may not import ${specifier}`;
  }
  const reach = REACHES_OUT.exec(source.replace(STRINGS, '""'));
  if (reach !== null) return `laws code may not use ${reach[0]}`;
  const proto = PROTO.exec(source);
  return proto === null ? null : `laws code may not use ${proto[0]}`;
}

let module;
try {
  ({ module } = await runnerImport(ENTRY, {
    root: core,
    logLevel: "silent",
    plugins: [
      {
        name: "invariant-score",
        enforce: "pre",
        resolveId(id) {
          return id === ENTRY ? `\0${ENTRY}` : null;
        },
        transform: {
          order: "post",
          handler(code, id) {
            if (id.startsWith("\0") || id.includes("/node_modules/")) return null;
            const reason = refusal(code);
            if (reason !== null) throw new Error(`${id}: ${reason}`);
            return null;
          },
        },
        load(id) {
          if (id !== `\0${ENTRY}`) return null;
          return [
            `export { laws } from ${JSON.stringify(file)};`,
            `export { evaluate, isDeclaration } from ${JSON.stringify(join(core, "test/invariants/law.ts"))};`,
          ].join("\n");
        },
      },
    ],
  }));
} catch (error) {
  send({
    nonce,
    error: `could not load: ${error instanceof Error ? error.message : String(error)}`,
  });
  process.exitCode = 1;
}

if (module !== undefined) {
  const { laws, evaluate, isDeclaration } = module;
  if (!Array.isArray(laws) || laws.length === 0 || !laws.every((d) => isDeclaration(d))) {
    send({
      nonce,
      error: "must export laws, a non-empty array of law() and counterexample() declarations",
    });
    process.exitCode = 1;
  } else {
    send({ nonce, declared: laws.map((d) => d.id) });
    const evaluations = [];
    for (const declaration of laws) evaluations.push(await evaluate(declaration));
    let reported = false;
    process.on("beforeExit", () => {
      if (reported) return;
      reported = true;
      send({ nonce, outcomes: evaluations.map((e) => e.settled()) });
    });
  }
}
