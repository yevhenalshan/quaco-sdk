import { sha3_256, sha3_512 } from "@noble/hashes/sha3.js";

/** Whole units. Numbers must be safe integers; use bigint or a decimal string above 2^53. */
export type Amount = bigint | number | string;

const MAX_U64 = (1n << 64n) - 1n;

export const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function fromHex(hex: string, length?: number): Uint8Array {
  if (!/^([0-9a-f]{2})*$/i.test(hex)) throw new Error("not a hexadecimal string");
  const out = Uint8Array.from(hex.match(/../g) ?? [], (x) => parseInt(x, 16));
  if (length !== undefined && out.length !== length) throw new RangeError(`expected ${length} bytes`);
  return out;
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function toU64(value: Amount): bigint {
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new RangeError("use bigint or string");
  if (typeof value === "string" && !/^\d+$/.test(value)) throw new RangeError(`not a whole number: ${value}`);
  const n = BigInt(value);
  if (n < 0n || n > MAX_U64) throw new RangeError("must fit in an unsigned 64-bit number");
  return n;
}

/** Canonical writer: exactly one encoding for every value. */
export class Writer {
  #parts: Uint8Array[] = [];

  byte(...values: number[]): this {
    return this.bytes(Uint8Array.from(values));
  }

  bytes(value: Uint8Array): this {
    this.#parts.push(value);
    return this;
  }

  flag(value: boolean | undefined): this {
    return this.byte(value ? 1 : 0);
  }

  /** Unsigned LEB128. */
  number(value: Amount): this {
    let n = toU64(value);
    const out: number[] = [];
    do {
      const low = Number(n & 127n);
      n >>= 7n;
      out.push(n > 0n ? low | 128 : low);
    } while (n > 0n);
    return this.byte(...out);
  }

  option(value: Uint8Array | null): this {
    this.flag(value !== null);
    return value === null ? this : this.bytes(value);
  }

  finish(): Uint8Array {
    return concat(this.#parts);
  }
}

function tagged(tag: string, parts: Uint8Array[]): Uint8Array {
  return concat([Uint8Array.of(tag.length), utf8(tag), ...parts]);
}

/** SHA3-256 with a purpose tag, so hashes of different things never coincide. */
export const hash = (tag: string, ...parts: Uint8Array[]): Uint8Array => sha3_256(tagged(tag, parts));

/** The 64 bytes that ML-DSA signs: purpose, network and data. */
export const message = (tag: string, chain: Uint8Array, payload: Uint8Array): Uint8Array =>
  sha3_512(tagged(tag, [chain, payload]));
