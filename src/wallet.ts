import { randomBytes } from "@noble/hashes/utils.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { addressOf, decodeAddress } from "./address.ts";
import { concat, fromHex, toHex } from "./codec.ts";
import { toBase64 } from "./http402.ts";
import {
  type Body,
  TAG_APPROVE,
  TAG_SEND,
  TAG_SPONSOR,
  encodeBody,
  isApproved,
  signingMessage,
} from "./operation.ts";

/** An ML-DSA-65 key pair. The 32-byte seed is the secret: keep it out of logs and web pages. */
export class Wallet {
  readonly publicKey: Uint8Array;
  /** The account that this key signs for. */
  readonly address: string;
  readonly #secret: Uint8Array;
  readonly #seed: Uint8Array;

  /**
   * An account keeps its address when its key is changed or recovered. After that the address does not follow from the
   * key, so pass it as `address`. Without it the wallet stands for the account that was made from this key.
   */
  constructor(seed: Uint8Array | string, address?: string) {
    this.#seed = typeof seed === "string" ? fromHex(seed.trim(), 32) : Uint8Array.from(seed);
    if (this.#seed.length !== 32) throw new RangeError("a seed has 32 bytes");
    const keys = ml_dsa65.keygen(this.#seed);
    this.publicKey = keys.publicKey;
    this.#secret = keys.secretKey;
    if (address !== undefined) decodeAddress(address);
    this.address = address ?? addressOf(keys.publicKey);
  }

  static random(): Wallet {
    return new Wallet(randomBytes(32));
  }

  /** Call only to store the key. */
  exportSeed(): string {
    return toHex(this.#seed);
  }

  /** What an agent shows to its owner. The Quaco wallet reads it and grants a mandate to this key. Not a secret. */
  agentCode(): string {
    // After a key change the key no longer proves the address, and the network knows it already.
    if (addressOf(this.publicKey) !== this.address) return `quaco-agent:${this.address}`;
    const key = toBase64(this.publicKey).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    return `quaco-agent:${this.address}?key=${key}`;
  }

  sign(body: Body, chain: string, tag: string): Uint8Array {
    return ml_dsa65.sign(signingMessage(body, chain, tag), this.#secret);
  }

  /** The sender's signature. `withKey` is for the first operation of the account. */
  signOperation(body: Body, chain: string, withKey: boolean): SignedOperation {
    return new SignedOperation(
      body,
      chain,
      toHex(this.sign(body, chain, TAG_SEND)),
      withKey ? toHex(this.publicKey) : null,
    );
  }
}

export type SignedJson = {
  body: Body;
  chain: string;
  signature: string;
  publicKey: string | null;
  approval: string | null;
  sponsorship: string | null;
};

/**
 * An operation with its signatures. It travels between the user, the recovery key holder and the
 * sponsor as JSON. A sponsor must check every field of `body` before calling `sponsor`.
 */
export class SignedOperation {
  approval: string | null = null;
  sponsorship: string | null = null;
  readonly body: Body;
  readonly chain: string;
  readonly signature: string;
  readonly publicKey: string | null;

  constructor(body: Body, chain: string, signature: string, publicKey: string | null) {
    this.body = body;
    this.chain = chain;
    this.signature = signature;
    this.publicKey = publicKey;
  }

  /** Signs with the account's recovery key. */
  approve(recovery: Wallet): this {
    if (!isApproved(this.body.op)) throw new Error("set `approved: true` in the operation first");
    this.approval = toHex(recovery.sign(this.body, this.chain, TAG_APPROVE));
    return this;
  }

  /** Agrees to pay the fee and the deposit of exactly this operation. */
  sponsor(sponsor: Wallet): this {
    if (this.body.sponsor !== sponsor.address) throw new Error("the operation names another sponsor");
    this.sponsorship = toHex(sponsor.sign(this.body, this.chain, TAG_SPONSOR));
    return this;
  }

  encode(): Uint8Array {
    if (isApproved(this.body.op) && !this.approval) throw new Error("the recovery key has not signed yet");
    if (this.body.sponsor && !this.sponsorship) throw new Error("the sponsor has not signed yet");
    const signatures = [this.signature, this.approval, this.sponsorship].filter((s) => s !== null);
    const key = this.publicKey === null ? [Uint8Array.of(0)] : [Uint8Array.of(1, 1), fromHex(this.publicKey, 1952)];
    return concat([encodeBody(this.body), ...key, ...signatures.map((s) => fromHex(s, 3309))]);
  }

  toJSON(): SignedJson {
    const { chain, signature, publicKey, approval, sponsorship } = this;
    const plain = JSON.stringify(this.body, (_, v) => (typeof v === "bigint" ? v.toString() : v));
    return { body: JSON.parse(plain), chain, signature, publicKey, approval, sponsorship };
  }

  static fromJSON(x: SignedJson): SignedOperation {
    const s = new SignedOperation(x.body, x.chain, x.signature, x.publicKey);
    s.approval = x.approval;
    s.sponsorship = x.sponsorship;
    encodeBody(s.body);
    return s;
  }
}
