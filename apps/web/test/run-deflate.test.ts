import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { RunDeflater } from "../src/editors/image/run-deflate";

/** A repeatable mix of noise and runs of one byte, from 1 to 700 long. */
function sample(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  let seed = 12345;
  const next = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed >>> 16;
  };
  for (let at = 0; at < length;) {
    const byte = next() & 3 ? next() & 255 : 0;
    const run = next() % 4 === 0 ? 1 + (next() % 700) : 1;
    bytes.fill(byte, at, Math.min(length, at + run));
    at += run;
  }
  return bytes;
}

function deflateInPieces(input: Uint8Array, sizes: readonly number[]): Buffer {
  const deflater = new RunDeflater();
  let at = 0;
  for (let i = 0; at < input.length; i++) {
    const size = sizes[i % sizes.length]!;
    deflater.push(input.subarray(at, at + size));
    at += size;
  }
  return inflateSync(deflater.finish());
}

describe("RunDeflater", () => {
  it("inflates to its input in one push", () => {
    const input = sample(100_000);
    expect(deflateInPieces(input, [input.length]).equals(input)).toBe(true);
  });

  it.each([
    ["one byte at a time", [1]],
    ["two and three bytes", [2, 3]],
    ["empty pushes between", [0, 257, 0, 1000]],
    ["uneven batches", [7, 4096, 1, 259, 65_536]],
  ])("inflates to its input pushed in %s", (_, sizes) => {
    const input = sample(150_000);
    expect(deflateInPieces(input, sizes).equals(input)).toBe(true);
  });

  it("continues a run from one push into the next", () => {
    const input = new Uint8Array(2000).fill(9);
    input.set([1, 2, 3], 0);
    for (const split of [3, 4, 5, 6, 260, 261, 262, 1999]) {
      const deflater = new RunDeflater();
      deflater.push(input.subarray(0, split));
      deflater.push(input.subarray(split));
      expect(inflateSync(deflater.finish()).equals(input)).toBe(true);
    }
  });

  it("writes an empty stream", () => {
    expect(inflateSync(new RunDeflater().finish()).length).toBe(0);
  });
});
