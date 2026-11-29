#!/usr/bin/env node
// Hill-climb score for "make edit.here faster". Lower is better; the baseline commit scores 100.
//
//   score = 50 * initialBytes / baselineBytes + 50 * geomean(instructions_w / baseline_w)
//
// initialBytes: gzip -9 bytes of every file dist/index.html loads before the app can run (entry
// script, modulepreloads, stylesheet). instructions_w: user-space instructions that 20 reps of
// core workload w retire (packages/core/bench/core.bench.ts), counted by `perf stat` around the
// timed reps only, with V8 in --predictable mode. Counts, not clocks: evo-1 is shared and wall
// time drifts 20% between runs, while these counts repeat to within 0.001%.
// Each workload's output checksum must match the baseline, so a step that changes results fails.
// Every failure exits non-zero: a failed or timed-out build or workload, a missing chunk, a zero
// or non-finite count, or a score that is not a finite positive number. No pipes, so no exit
// code is lost.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";

const print = (line) => process.stdout.write(`${line}\n`);

const root = path.resolve(import.meta.dirname, "..");
const baselinePath = path.join(root, "bench/baseline.json");
const writeBaseline = process.argv.includes("--write-baseline");
const quiet = { stdio: ["ignore", "ignore", "inherit"], cwd: root, timeout: 300_000 };
const fail = (message) => {
  console.error(message);
  process.exit(1);
};

execFileSync("pnpm", ["-C", "apps/web", "build"], quiet);
const dist = path.join(root, "apps/web/dist");
const html = readFileSync(path.join(dist, "index.html"), "utf8");
const refs = [
  ...html.matchAll(/<script[^>]*type="module"[^>]*src="([^"]+)"/g),
  ...html.matchAll(/<link[^>]*rel="(?:modulepreload|stylesheet)"[^>]*href="([^"]+)"/g),
].map((m) => m[1]);
if (refs.length < 2) fail(`expected the entry script and its preloads, found ${refs}`);
const files = Object.fromEntries(
  refs.map((ref) => [ref, gzipSync(readFileSync(path.join(dist, ref)), { level: 9 }).length]),
);
const bytes = Object.values(files).reduce((a, b) => a + b, 0);
if (Object.values(files).some((b) => !(b > 0)))
  fail(`an initial file is empty: ${JSON.stringify(files)}`);

const tmp = mkdtempSync(path.join(process.env.TMPDIR ?? path.join(root, ".."), "bench."));
const count = (script, name, index) =>
  new Promise((resolve, reject) => {
    const ctl = path.join(tmp, `ctl${index}`);
    const ack = path.join(tmp, `ack${index}`);
    execFileSync("mkfifo", ["-m", "666", ctl, ack]);
    const env = ["env", `PATH=${process.env.PATH}`, `PERF_CTL=${ctl}`, `PERF_ACK=${ack}`];
    const child = spawn(
      "sudo",
      [
        "-n",
        "perf",
        "stat",
        "--control",
        `fifo:${ctl},${ack}`,
        "-D",
        "-1",
        "-x,",
        "-e",
        "instructions:u",
        "--",
        "sudo",
        "-n",
        "-u",
        process.env.USER,
        ...env,
        "node",
        "--predictable",
        script,
        name,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`workload ${name} timed out after 300s`));
    }, 300_000);
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => {
      clearTimeout(timer);
      const instructions = /^(\d+),,instructions:u/m.exec(err)?.[1];
      const checksum = /^checksum \S+ (\d+)$/m.exec(out)?.[1];
      if (code !== 0 || !(Number(instructions) > 0) || checksum === undefined) {
        reject(new Error(`workload ${name} failed (exit ${code}):\n${out}\n${err}`));
      } else resolve({ instructions: Number(instructions), checksum: Number(checksum) });
    });
  });

try {
  const out = path.join(tmp, "out");
  execFileSync(
    path.join(root, "apps/web/node_modules/.bin/vite"),
    ["build", "--config", "bench/vite.config.ts"],
    {
      ...quiet,
      cwd: path.join(root, "packages/core"),
      env: { ...process.env, BENCH_DIR: out },
    },
  );
  const script = path.join(out, "core.bench.mjs");
  const names = execFileSync("node", [script, "--list"], { encoding: "utf8", timeout: 60_000 })
    .trim()
    .split("\n")
    .filter((n) => n !== "");
  if (names.length === 0) fail("the bench lists no workloads");
  const results = {};
  const queue = [...names];
  await Promise.all(
    Array.from({ length: 4 }, async (_, lane) => {
      for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
        results[name] = await count(script, name, `${lane}-${name}`);
      }
    }),
  );
  if (writeBaseline) {
    const ordered = Object.fromEntries(names.map((n) => [n, results[n]]));
    writeFileSync(baselinePath, JSON.stringify({ bytes, files, results: ordered }, null, 2) + "\n");
  }
  const base = JSON.parse(readFileSync(baselinePath, "utf8"));
  const baseNames = Object.keys(base.results);
  if (baseNames.join() !== names.join()) fail(`workloads changed: ${names} vs ${baseNames}`);
  let logSum = 0;
  for (const n of names) {
    const now = results[n];
    const was = base.results[n];
    if (now.checksum !== was.checksum) {
      console.error(`${n}: checksum ${now.checksum} != baseline ${was.checksum}, outputs changed`);
      process.exit(1);
    }
    const ratio = now.instructions / was.instructions;
    logSum += Math.log(ratio);
    print(
      `${n.padEnd(14)} ${(now.instructions / 1e6).toFixed(1).padStart(9)}M instr  x${ratio.toFixed(4)}`,
    );
  }
  const geo = Math.exp(logSum / names.length);
  for (const [f, b] of Object.entries(files)) print(`${f.padEnd(48)} ${b} B gzip`);
  print(`initial ${bytes} B gzip (base ${base.bytes}), bench geomean ratio ${geo.toFixed(4)}`);
  const score = 50 * (bytes / base.bytes) + 50 * geo;
  if (!Number.isFinite(score) || score <= 0) fail(`score ${score} is not a finite positive number`);
  print(score.toFixed(3));
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
