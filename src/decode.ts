import { encodeAddress } from "./address.ts";
import { toHex } from "./codec.ts";
import {
  type Body,
  MAX_OUTPUTS,
  type Operation,
  type Output,
  PUBLIC_KEY_BYTES,
  SIGNATURE_BYTES,
  cosigners,
  encodeBody,
} from "./operation.ts";

class Reader {
  #at = 0;
  readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }

  take(n: number): Uint8Array {
    if (this.#at + n > this.bytes.length) throw new Error("BAD_ENCODING");
    return this.bytes.subarray(this.#at, (this.#at += n));
  }

  byte(): number {
    return this.take(1)[0]!;
  }

  flag(): boolean {
    const b = this.byte();
    if (b > 1) throw new Error("BAD_ENCODING");
    return b === 1;
  }

  number(): bigint {
    let n = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      const b = this.byte();
      n |= BigInt(b & 127) << shift;
      if (b < 128) return n;
    }
    throw new Error("BAD_ENCODING");
  }

  option<T>(read: () => T): T | null {
    return this.flag() ? read() : null;
  }

  get rest(): number {
    return this.bytes.length - this.#at;
  }

  get position(): number {
    return this.#at;
  }
}

function operation(r: Reader): Operation {
  const id = () => toHex(r.take(32));
  const address = () => encodeAddress(r.take(32));
  const outputs = (): Output[] => {
    const n = Number(r.number());
    if (n > MAX_OUTPUTS) throw new Error("TOO_MANY_OUTPUTS");
    return Array.from({ length: n }, () => {
      const [to, amount, reference] = [address(), r.number(), r.option(id)];
      return reference === null ? { to, amount } : { to, amount, reference };
    });
  };
  // Properties are read in the order in which they are written here.
  switch (r.byte()) {
    case 1:
      return { type: "pay", approved: r.flag(), outputs: outputs() };
    case 16:
      return { type: "close_account", to: address() };
    case 17:
      return {
        type: "grant_mandate",
        agent: address(),
        agentKey: r.option(() => {
          if (r.byte() !== 1) throw new Error("UNKNOWN_SUITE");
          return toHex(r.take(PUBLIC_KEY_BYTES));
        }),
        asset: r.option(id),
        perPayment: r.number(),
        perDay: r.number(),
        costsPerDay: r.number(),
        total: r.option(() => r.number()),
        expiresAt: r.number(),
        recipients: Array.from({ length: r.byte() }, address),
      };
    case 18:
      return { type: "revoke_mandate", mandate: id() };
    case 19:
      return { type: "agent_pay", mandate: id(), outputs: outputs() };
    case 32:
      return {
        type: "create_asset",
        symbol: String.fromCharCode(...r.take(r.byte())),
        decimals: r.byte(),
        cap: r.number(),
        metadata: r.option(id),
        initial: r.number(),
        minter: r.option(address),
      };
    case 33:
      return { type: "transfer_asset", approved: r.flag(), asset: id(), outputs: outputs() };
    case 34:
      return { type: "mint", approved: r.flag(), asset: id(), to: address(), amount: r.number() };
    case 35:
      return { type: "burn", approved: r.flag(), asset: id(), amount: r.number() };
    case 36:
      return { type: "set_minter", approved: r.flag(), asset: id(), minter: r.option(address) };
    case 37:
      return { type: "accept_minter", asset: id() };
    case 38:
      return { type: "close_asset", asset: id() };
    default:
      throw new Error("BAD_ENCODING");
  }
}

function read(r: Reader): Body {
  const version = r.byte();
  if (version !== 1 && version !== 2) throw new Error("BAD_ENCODING");
  if (r.byte() !== 1) throw new Error("UNKNOWN_SUITE");
  const address = () => encodeAddress(r.take(32));
  const body = { sender: address(), sequence: r.number(), maxFee: r.number(), validUntil: r.number() };
  const extra = version === 2 ? { maxDeposit: r.number(), sponsor: r.option(address) } : {};
  const b: Body = { ...body, ...extra, op: operation(r) };
  // There is exactly one encoding for every operation. Anything else would have another id.
  const [again, bytes] = [encodeBody(b), r.bytes.subarray(0, r.position)];
  if (toHex(again) !== toHex(bytes)) throw new Error("BAD_ENCODING");
  return b;
}

/** Reads the operation without signatures. Throws if the bytes are not exactly one operation. */
export function decodeBody(bytes: Uint8Array): Body {
  const r = new Reader(bytes);
  const body = read(r);
  if (r.rest !== 0) throw new Error("BAD_ENCODING");
  return body;
}

export type Signed = { body: Body; publicKey: string | null; signatures: string[] };

/** Reads a complete operation. Signatures are only read here, the node checks them. */
export function decodeSigned(bytes: Uint8Array): Signed {
  const r = new Reader(bytes);
  const body = read(r);
  const publicKey = r.option(() => {
    if (r.byte() !== 1) throw new Error("UNKNOWN_SUITE");
    return toHex(r.take(PUBLIC_KEY_BYTES));
  });
  const signatures = Array.from({ length: 1 + cosigners(body) }, () => toHex(r.take(SIGNATURE_BYTES)));
  if (r.rest !== 0) throw new Error("BAD_ENCODING");
  return { body, publicKey, signatures };
}
