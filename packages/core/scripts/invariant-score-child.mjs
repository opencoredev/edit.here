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
// channel lives on process, which freezing does not cover. Test code (every first-party module
// outside src, bar law.ts) gets law() and counterexample() but not the evaluator, and a fast-check
// without its runners (assert, check, property, sample, global configuration and the like). From
// effect it gets only Effect and Exit, since effect carries its own property runner
// (Arbitrary.checkEffect); xstate is the only other package it may import, and no subpaths. So
// the evaluator's runs are the only property runs. The check is a tripwire for reviewed code, not a
// sandbox. Not meant to be run by hand.
import { isBuiltin } from "node:module";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAst, runnerImport } from "vite";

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
const LAW = join(core, "test/invariants/law.ts");
const SRC = join(core, "src") + sep;
const RUNNERS = new Set([
  "assert",
  "check",
  "property",
  "asyncProperty",
  "sample",
  "statistics",
  "modelRun",
  "asyncModelRun",
  "scheduledModelRun",
  "configureGlobal",
  "readConfigureGlobal",
  "resetConfigureGlobal",
  "installGlobalPlugin",
  "beforeEach",
  "afterEach",
  "default",
]);
const facade = (from, names) =>
  `import * as all from ${JSON.stringify(from)};\nexport const { ${names.join(", ")} } = all;\n`;
const VIRTUAL = new Map([
  [
    "\0invariant-score:fast-check",
    facade(
      "fast-check",
      Object.keys(await import("fast-check")).filter((name) => !RUNNERS.has(name)),
    ),
  ],
  ["\0invariant-score:effect", facade("effect", ["Effect", "Exit"])],
  ["\0invariant-score:law", `export { law, counterexample } from ${JSON.stringify(LAW)};\n`],
]);
const FACADE = "/@invariant-score/";
const PACKAGES = new Map([
  ["fast-check", "fast-check"],
  ["effect", "effect"],
  ["xstate", null],
]);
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
const COMMENTS = /\/\*[\s\S]*?\*\/|\/\/.*$/gm;
const STRINGS = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g;
const REACHES_OUT =
  /\b(?:process|globalThis|global|eval|require|Function|Reflect|Proxy)\b|\bimport\s*[(.]|\.constructor\b/;
const PROTO = /\.\s*constructor\b|\[\s*["'`]constructor|__proto__|\bprototype\b/;

function specifiers(code) {
  return parseAst(code).body.flatMap((node) =>
    (node.type === "ImportDeclaration" ||
      node.type === "ExportAllDeclaration" ||
      node.type === "ExportNamedDeclaration") &&
    node.source
      ? [node.source]
      : [],
  );
}

function reachesOut(node) {
  if (node === null || typeof node !== "object") return null;
  if (node.type === "ImportExpression") return "import()";
  if (node.type === "MetaProperty") return "import.meta";
  for (const child of Object.values(node)) {
    const found = reachesOut(child);
    if (found !== null) return found;
  }
  return null;
}

function refusal(code) {
  const dynamic = reachesOut(parseAst(code));
  if (dynamic !== null) return `laws code may not use ${dynamic}`;
  const source = code.replace(COMMENTS, "");
  for (const { value: specifier } of specifiers(code)) {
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
        resolveId(source) {
          if (source === ENTRY) return `\0${ENTRY}`;
          return source.startsWith(FACADE)
            ? `\0invariant-score:${source.slice(FACADE.length)}`
            : null;
        },
        transform: {
          order: "post",
          async handler(code, id) {
            if (id.startsWith("\0") || id.includes("/node_modules/")) return null;
            const reason = refusal(code);
            if (reason !== null) throw new Error(`${id}: ${reason}`);
            const path = id.split("?")[0];
            if (path.startsWith(SRC) || path === LAW) return null;
            const facades = [];
            for (const node of specifiers(code)) {
              const specifier = node.value;
              if (specifier.startsWith("node:") || isBuiltin(specifier)) continue;
              if (!specifier.startsWith(".") && !specifier.startsWith("/")) {
                if (!PACKAGES.has(specifier))
                  throw new Error(`${path}: laws code may not import ${specifier}`);
                const target = PACKAGES.get(specifier);
                if (target !== null) facades.push([node, `${FACADE}${target}`]);
                continue;
              }
              const resolved = await this.resolve(specifier, id, { skipSelf: true });
              const target = resolved?.id ?? "";
              if (
                specifier.includes("?") ||
                !target.startsWith(core + sep) ||
                target.includes(`${sep}node_modules${sep}`)
              )
                throw new Error(
                  `${path}: laws code may import only first-party modules (${specifier})`,
                );
              if (target === LAW) facades.push([node, `${FACADE}law`]);
            }
            return facades.reduceRight(
              (out, [node, target]) =>
                out.slice(0, node.start) + JSON.stringify(target) + out.slice(node.end),
              code,
            );
          },
        },
        load(id) {
          if (VIRTUAL.has(id)) return VIRTUAL.get(id);
          if (id !== `\0${ENTRY}`) return null;
          return [
            `export { laws } from ${JSON.stringify(file)};`,
            `export { evaluate, isDeclaration } from ${JSON.stringify(LAW)};`,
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
