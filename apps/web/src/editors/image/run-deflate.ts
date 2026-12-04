/**
 * A deflate (zlib format) encoder that finds only runs of one repeated byte and codes each block
 * with its own Huffman tables. A photo after the Paeth filter is mostly small differences and runs
 * of zero, which this writes almost as small as a full match search, in a fraction of the time.
 */

type Bytes = Uint8Array<ArrayBuffer>;

const MIN_RUN = 3;
const MAX_RUN = 258;
const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
/** The order a dynamic block lists the code length code's lengths in. */
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const END_OF_BLOCK = 256;
const LITERAL_LENGTH_CODES = 286;

/** For each run length, the index of its length code (257 + index) in LENGTH_BASE. */
const LENGTH_CODE = (() => {
  const table = new Uint8Array(MAX_RUN + 1);
  for (let code = 0; code < LENGTH_BASE.length; code++) {
    const last = code + 1 < LENGTH_BASE.length ? LENGTH_BASE[code + 1]! - 1 : MAX_RUN;
    for (let length = LENGTH_BASE[code]!; length <= last; length++) table[length] = code;
  }
  table[MAX_RUN] = LENGTH_BASE.length - 1;
  return table;
})();

/**
 * Huffman code lengths of at most `limit` bits for symbols seen `counts` times. Halving the
 * counts until the tree fits keeps every length within the limit and the code complete.
 */
function codeLengths(counts: Uint32Array, limit: number): Uint8Array<ArrayBuffer> {
  const lengths = new Uint8Array(counts.length);
  const weights = Uint32Array.from(counts);
  const used: number[] = [];
  for (let symbol = 0; symbol < weights.length; symbol++)
    if (weights[symbol]! > 0) used.push(symbol);
  // A code needs two symbols; give a lone one a partner that is never written.
  while (used.length < 2) {
    const partner = used[0] === 0 ? 1 : 0;
    weights[partner] = 1;
    used.push(partner);
    used.sort((a, b) => a - b);
  }
  for (;;) {
    const leaves = used.toSorted((a, b) => weights[a]! - weights[b]! || a - b);
    const nodes = leaves.length * 2 - 1;
    const weight = new Float64Array(nodes);
    const parent = new Int32Array(nodes);
    leaves.forEach((symbol, i) => (weight[i] = weights[symbol]!));
    // Two queues: leaves in weight order, then merged nodes, which come out in weight order too.
    let leaf = 0;
    let merged = leaves.length;
    let next = leaves.length;
    const take = () => {
      if (leaf < leaves.length && (merged >= next || weight[leaf]! <= weight[merged]!))
        return leaf++;
      return merged++;
    };
    while (next < nodes) {
      const a = take();
      const b = take();
      weight[next] = weight[a]! + weight[b]!;
      parent[a] = next;
      parent[b] = next;
      next += 1;
    }
    const depth = new Uint8Array(nodes);
    let deepest = 0;
    for (let node = nodes - 2; node >= 0; node--) {
      depth[node] = depth[parent[node]!]! + 1;
      if (node < leaves.length) deepest = Math.max(deepest, depth[node]!);
    }
    if (deepest <= limit) {
      leaves.forEach((symbol, i) => (lengths[symbol] = depth[i]!));
      return lengths;
    }
    for (const symbol of used) weights[symbol] = (weights[symbol]! >>> 1) | 1;
  }
}

/** Canonical codes for `lengths`, bit-reversed because deflate writes codes from the top bit. */
function canonicalCodes(lengths: Uint8Array): Uint16Array<ArrayBuffer> {
  const perLength = new Uint16Array(16);
  for (const length of lengths) if (length > 0) perLength[length]! += 1;
  const nextCode = new Uint16Array(16);
  for (let length = 1, code = 0; length < 16; length++) {
    code = (code + perLength[length - 1]!) << 1;
    nextCode[length] = code;
  }
  const codes = new Uint16Array(lengths.length);
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    const length = lengths[symbol]!;
    if (length === 0) continue;
    let code = nextCode[length]!;
    nextCode[length] = code + 1;
    let reversed = 0;
    for (let bit = 0; bit < length; bit++) {
      reversed = (reversed << 1) | (code & 1);
      code >>>= 1;
    }
    codes[symbol] = reversed;
  }
  return codes;
}

/** Streams bytes through run-only deflate; each `push` writes one block. */
export class RunDeflater {
  private bytes: Bytes = new Uint8Array(1 << 16);
  private length = 0;
  /** Bits not yet written out, low bit first, and how many there are (always under 8). */
  private bits = 0;
  private bitCount = 0;
  /** The last byte pushed, which a run at the start of the next block may repeat. */
  private previous = -1;
  private adlerA = 1;
  private adlerB = 0;

  constructor() {
    // zlib header: deflate with a 32 KiB window, no dictionary, check bits making it divisible by 31.
    this.bytes[0] = 0x78;
    this.bytes[1] = 0x01;
    this.length = 2;
  }

  push(input: Uint8Array): void {
    if (input.length === 0) return;
    this.checksum(input);
    const size = input.length;
    const symbols = new Uint16Array(size);
    const extras = new Uint8Array(size);
    const counts = new Uint32Array(LITERAL_LENGTH_CODES);
    let n = 0;
    let previous = this.previous;
    for (let i = 0; i < size;) {
      const byte = input[i]!;
      if (byte === previous && i + 2 < size && input[i + 1] === byte && input[i + 2] === byte) {
        const end = Math.min(size, i + MAX_RUN);
        let at = i + MIN_RUN;
        while (at < end && input[at] === byte) at += 1;
        const run = at - i;
        const code = LENGTH_CODE[run]!;
        symbols[n] = 257 + code;
        extras[n] = run - LENGTH_BASE[code]!;
        counts[257 + code]! += 1;
        n += 1;
        i = at;
        continue;
      }
      symbols[n] = byte;
      counts[byte]! += 1;
      n += 1;
      previous = byte;
      i += 1;
    }
    this.previous = previous;
    counts[END_OF_BLOCK] = 1;
    this.block(symbols, extras, n, counts);
  }

  /** Bytes written and not yet taken. */
  get written(): number {
    return this.length;
  }

  /** Hands over the whole bytes written so far; the bits of a last partial byte stay. */
  take(): Bytes {
    const done = this.bytes.slice(0, this.length);
    this.length = 0;
    return done;
  }

  /** Ends the stream with an empty final block and the Adler-32 of everything pushed. */
  finish(): Bytes {
    this.reserve(8);
    // Final block, fixed codes, holding only its end (seven zero bits).
    this.writeBits(1, 1);
    this.writeBits(1, 2);
    this.writeBits(0, 7);
    if (this.bitCount > 0) this.writeBits(0, 8 - this.bitCount);
    const result = this.bytes.slice(0, this.length + 4);
    new DataView(result.buffer).setUint32(this.length, ((this.adlerB << 16) | this.adlerA) >>> 0);
    return result;
  }

  /** Makes room for `more` bytes, so writes up to then need no checks. */
  private reserve(more: number): void {
    if (this.length + more + 8 <= this.bytes.length) return;
    const grown = new Uint8Array(Math.max(this.bytes.length * 2, this.length + more + 8));
    grown.set(this.bytes.subarray(0, this.length));
    this.bytes = grown;
  }

  private writeBits(value: number, count: number): void {
    this.bits |= value << this.bitCount;
    this.bitCount += count;
    while (this.bitCount >= 8) {
      this.bytes[this.length++] = this.bits & 255;
      this.bits >>>= 8;
      this.bitCount -= 8;
    }
  }

  private checksum(input: Uint8Array): void {
    let a = this.adlerA;
    let b = this.adlerB;
    // 5552 bytes is the most that can be summed before b could pass 2^32.
    for (let start = 0; start < input.length; start += 5552) {
      const end = Math.min(input.length, start + 5552);
      let i = start;
      for (; i + 4 <= end; i += 4) {
        a += input[i]!;
        b += a;
        a += input[i + 1]!;
        b += a;
        a += input[i + 2]!;
        b += a;
        a += input[i + 3]!;
        b += a;
      }
      for (; i < end; i++) {
        a += input[i]!;
        b += a;
      }
      a %= 65521;
      b %= 65521;
    }
    this.adlerA = a;
    this.adlerB = b;
  }

  private block(symbols: Uint16Array, extras: Uint8Array, n: number, counts: Uint32Array): void {
    const literalLengths = codeLengths(counts, 15);
    const literalCodes = canonicalCodes(literalLengths);
    let literalCount = LITERAL_LENGTH_CODES;
    while (literalCount > 257 && literalLengths[literalCount - 1] === 0) literalCount -= 1;
    // Every run is one byte back: distance code 0. Code 1 is listed too, so the code is complete.
    const distanceLengths = [1, 1];

    // Both tables' lengths, run-length coded with symbols 16 (repeat), 17 and 18 (zeros).
    const all = [...literalLengths.subarray(0, literalCount), ...distanceLengths];
    const lengthSymbols: number[] = [];
    const lengthExtras: number[] = [];
    const lengthCounts = new Uint32Array(19);
    const put = (symbol: number, extra: number) => {
      lengthSymbols.push(symbol);
      lengthExtras.push(extra);
      lengthCounts[symbol]! += 1;
    };
    for (let i = 0; i < all.length;) {
      const length = all[i]!;
      let run = 1;
      while (i + run < all.length && all[i + run] === length) run += 1;
      i += run;
      if (length === 0) {
        for (; run >= 11; run -= Math.min(run, 138)) put(18, Math.min(run, 138) - 11);
        if (run >= 3) {
          put(17, run - 3);
          run = 0;
        }
      } else {
        put(length, 0);
        run -= 1;
        for (; run >= 3; run -= Math.min(run, 6)) put(16, Math.min(run, 6) - 3);
      }
      for (; run > 0; run--) put(length, 0);
    }
    const codeLengthLengths = codeLengths(lengthCounts, 7);
    const codeLengthCodes = canonicalCodes(codeLengthLengths);
    let codeLengthCount = 19;
    while (
      codeLengthCount > 4 &&
      codeLengthLengths[CODE_LENGTH_ORDER[codeLengthCount - 1]!] === 0
    ) {
      codeLengthCount -= 1;
    }

    // At most 15 code bits, 5 extra bits and 1 distance bit per symbol.
    this.reserve(Math.ceil((n * 21 + (all.length + 30) * 7) / 8) + 16);
    this.writeBits(0, 1);
    this.writeBits(2, 2);
    this.writeBits(literalCount - 257, 5);
    this.writeBits(distanceLengths.length - 1, 5);
    this.writeBits(codeLengthCount - 4, 4);
    for (let i = 0; i < codeLengthCount; i++) {
      this.writeBits(codeLengthLengths[CODE_LENGTH_ORDER[i]!]!, 3);
    }
    lengthSymbols.forEach((symbol, i) => {
      this.writeBits(codeLengthCodes[symbol]!, codeLengthLengths[symbol]!);
      if (symbol >= 16) this.writeBits(lengthExtras[i]!, symbol === 16 ? 2 : symbol === 17 ? 3 : 7);
    });

    // The symbols, with the writer's state held in locals: this loop is most of the encoder's time.
    const bytes = this.bytes;
    let at = this.length;
    let bits = this.bits;
    let bitCount = this.bitCount;
    for (let i = 0; i < n; i++) {
      const symbol = symbols[i]!;
      bits |= literalCodes[symbol]! << bitCount;
      bitCount += literalLengths[symbol]!;
      if (symbol > END_OF_BLOCK) {
        bits |= extras[i]! << bitCount;
        // The extra bits, then distance code 0's one-bit code, which is 0.
        bitCount += LENGTH_EXTRA[symbol - 257]! + 1;
      }
      while (bitCount >= 8) {
        bytes[at++] = bits & 255;
        bits >>>= 8;
        bitCount -= 8;
      }
    }
    this.length = at;
    this.bits = bits;
    this.bitCount = bitCount;
    this.writeBits(literalCodes[END_OF_BLOCK]!, literalLengths[END_OF_BLOCK]!);
  }
}
