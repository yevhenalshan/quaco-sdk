import { sha3_256 } from "@noble/hashes/sha3.js";
import { concat, utf8 } from "./codec.ts";

/** Prefix of test network addresses. */
export const ADDRESS_PREFIX = "tquaco";
const ALPHABET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const PREFIX_VALUES = [
  ...[...utf8(ADDRESS_PREFIX)].map((c) => c >> 5),
  0,
  ...[...utf8(ADDRESS_PREFIX)].map((c) => c & 31),
];

function polymod(values: number[]): number {
  const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let c = 1;
  for (const v of values) {
    const top = c >>> 25;
    c = ((c & 0x1ffffff) << 5) ^ v;
    generators.forEach((g, i) => {
      if ((top >> i) & 1) c ^= g;
    });
  }
  return c >>> 0;
}

/** Address of an account: SHA3-256 of the tag, the signature suite and the ML-DSA-65 public key. */
export function addressOf(publicKey: Uint8Array): string {
  if (publicKey.length !== 1952) throw new RangeError("an ML-DSA-65 public key has 1952 bytes");
  return encodeAddress(sha3_256(concat([utf8("QUACO/ACCOUNT/V1"), new Uint8Array([0, 1]), publicKey])));
}

export function encodeAddress(bytes: Uint8Array): string {
  if (bytes.length !== 32) throw new RangeError("an address has 32 bytes");
  const data: number[] = [];
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      data.push((value >> bits) & 31);
      value &= (1 << bits) - 1;
    }
  }
  data.push((value << (5 - bits)) & 31);
  const sum = polymod([...PREFIX_VALUES, ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  for (let i = 5; i >= 0; i--) data.push((sum >>> (5 * i)) & 31);
  return `${ADDRESS_PREFIX}1${data.map((v) => ALPHABET[v]).join("")}`;
}

/** Throws if the address has a typo, another prefix or upper-case letters. */
export function decodeAddress(address: string): Uint8Array {
  const bad = () => new Error(`not a ${ADDRESS_PREFIX} address: ${address}`);
  if (!address.startsWith(`${ADDRESS_PREFIX}1`)) throw bad();
  const data = [...address.slice(ADDRESS_PREFIX.length + 1)].map((c) => ALPHABET.indexOf(c));
  if (data.length !== 58 || data.includes(-1) || polymod([...PREFIX_VALUES, ...data]) !== 1) throw bad();
  const out = new Uint8Array(32);
  let bits = 0;
  let value = 0;
  let n = 0;
  for (const v of data.slice(0, 52)) {
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[n++] = value >> bits;
      value &= (1 << bits) - 1;
    }
  }
  if (value !== 0) throw bad();
  return out;
}
