import { decodeAddress } from "./address.ts";
import { type Amount, Writer, concat, fromHex, hash, message, toHex, toU64, utf8 } from "./codec.ts";

export type Output = {
  to: string;
  amount: Amount;
  /** 32 bytes in hex, for example an invoice number hash. Public. */
  reference?: string;
};

/** `approved` means that the account's recovery key signs too, which lifts the daily limit. */
type Approved = { approved?: boolean };

/** Payment in QUACO, amounts in uquaco. One to 1024 outputs, all or nothing. */
export type Pay = { type: "pay"; outputs: Output[] } & Approved;
/** Sends the rest to `to` and returns the storage deposit to whoever paid it. */
export type CloseAccount = { type: "close_account"; to: string };
/** QPQRC-20. Without a minter the initial supply is final. */
export type CreateAsset = {
  type: "create_asset";
  /** 2 to 12 ASCII letters or digits. Not unique: only the asset id identifies a token. */
  symbol: string;
  /** 0 to 9. */
  decimals: number;
  /** The most units that can exist at the same time. */
  cap: Amount;
  initial: Amount;
  minter?: string | null;
  /** SHA3-256 of a description file, in hex. The network does not store the file. */
  metadata?: string | null;
};
export type TransferAsset = { type: "transfer_asset"; asset: string; outputs: Output[] } & Approved;
export type Mint = { type: "mint"; asset: string; to: string; amount: Amount } & Approved;
export type Burn = { type: "burn"; asset: string; amount: Amount } & Approved;
/** Offers the minting right to another account; `null` ends minting forever. */
export type SetMinter = { type: "set_minter"; asset: string; minter: string | null } & Approved;
export type AcceptMinter = { type: "accept_minter"; asset: string };
/** Possible once no units are left. Returns the asset deposit. */
export type CloseAsset = { type: "close_asset"; asset: string };

/**
 * QPQRC-401. Lets another account pay from this one within fixed limits. Every node checks them.
 * Any change of the owner's keys ends the mandate.
 */
export type GrantMandate = {
  type: "grant_mandate";
  agent: string;
  /** The agent's public key in hex. It makes the agent's first payment as short as the next ones. */
  agentKey?: string | null;
  /** Token id. Leave it out for QUACO. */
  asset?: string | null;
  /** The most in one payment, without network costs. */
  perPayment: Amount;
  /** The most per 24 hours from the first payment. For QUACO it includes fees and deposits. */
  perDay: Amount;
  /** Only for tokens: the most uquaco per 24 hours for fees and deposits. */
  costsPerDay?: Amount;
  /** The most over the whole life, counted like `perDay`. */
  total?: Amount | null;
  /** Unix time in seconds, at most 366 days ahead. */
  expiresAt: Amount;
  /** At most 16 addresses. Leave it out to allow anyone. */
  recipients?: string[];
};
export type RevokeMandate = { type: "revoke_mandate"; mandate: string };
/** Signed by the agent, paid by the owner of the mandate. */
export type AgentPay = { type: "agent_pay"; mandate: string; outputs: Output[] };

export type Operation =
  | Pay
  | GrantMandate
  | RevokeMandate
  | AgentPay
  | CloseAccount
  | CreateAsset
  | TransferAsset
  | Mint
  | Burn
  | SetMinter
  | AcceptMinter
  | CloseAsset;

export type Body = {
  sender: string;
  sequence: Amount;
  /** uquaco. In format 1 this also covers the deposit for new accounts. */
  maxFee: Amount;
  /** Unix time in seconds. */
  validUntil: Amount;
  op: Operation;
  /** The largest storage deposit the payer agrees to. Leave it out for format 1. */
  maxDeposit?: Amount;
  /** Pays the fee and the deposit instead of the sender. Format 2 only. */
  sponsor?: string | null;
};

export const MAX_OUTPUTS = 1024;
export const MAX_RECIPIENTS = 16;
export const SIGNATURE_BYTES = 3309;
export const PUBLIC_KEY_BYTES = 1952;
export const TAG_SEND = "QUACO/TX/V2";
export const TAG_APPROVE = "QUACO/APPROVE/V2";
export const TAG_SPONSOR = "QUACO/SPONSOR/V1";

const id32 = (hex: string) => fromHex(hex, 32);
const maybe = <T>(value: T | null | undefined, f: (x: T) => Uint8Array) => (value == null ? null : f(value));

function symbol(s: string): Uint8Array {
  if (!/^[A-Za-z][A-Za-z0-9]{1,11}$/.test(s) || s.toUpperCase() === "QUACO") {
    throw new Error("a symbol has 2 to 12 ASCII letters or digits, starts with a letter and is not QUACO");
  }
  return utf8(s);
}

function outputs(w: Writer, list: Output[]): Writer {
  if (list.length < 1 || list.length > MAX_OUTPUTS) throw new RangeError(`1 to ${MAX_OUTPUTS} outputs`);
  w.number(list.length);
  for (const o of list) {
    w.bytes(decodeAddress(o.to)).number(o.amount).option(maybe(o.reference, id32));
  }
  return w;
}

/** Sorted as the network requires. The order has no meaning. */
function recipients(list: string[]): Uint8Array[] {
  const sorted = [...new Set(list)].map((a) => toHex(decodeAddress(a))).sort();
  if (sorted.length > MAX_RECIPIENTS) throw new RangeError(`at most ${MAX_RECIPIENTS} recipients`);
  return sorted.map((a) => fromHex(a));
}

export function encodeBody(body: Body): Uint8Array {
  const { op } = body;
  const platform = body.maxDeposit !== undefined;
  if (!platform && (op.type !== "pay" || body.sponsor)) throw new Error(`${op.type} needs maxDeposit`);
  const w = new Writer()
    .byte(platform ? 2 : 1, 1)
    .bytes(decodeAddress(body.sender))
    .number(body.sequence)
    .number(body.maxFee)
    .number(body.validUntil);
  if (body.maxDeposit !== undefined) {
    w.number(body.maxDeposit).option(maybe(body.sponsor, decodeAddress));
  }
  switch (op.type) {
    case "pay":
      return outputs(w.byte(1).flag(op.approved), op.outputs).finish();
    case "close_account":
      return w.byte(16).bytes(decodeAddress(op.to)).finish();
    case "grant_mandate": {
      const allowed = recipients(op.recipients ?? []);
      const key = maybe(op.agentKey, (k) => concat([Uint8Array.of(1), fromHex(k, PUBLIC_KEY_BYTES)]));
      const total = op.total ?? null;
      w.byte(17).bytes(decodeAddress(op.agent)).option(key).option(maybe(op.asset, id32));
      w.number(op.perPayment).number(op.perDay).number(op.costsPerDay ?? 0).flag(total !== null);
      if (total !== null) w.number(total);
      return w.number(op.expiresAt).byte(allowed.length).bytes(concat(allowed)).finish();
    }
    case "revoke_mandate":
      return w.byte(18).bytes(id32(op.mandate)).finish();
    case "agent_pay":
      return outputs(w.byte(19).bytes(id32(op.mandate)), op.outputs).finish();
    case "create_asset": {
      const s = symbol(op.symbol);
      if (!Number.isInteger(op.decimals) || op.decimals < 0 || op.decimals > 9) throw new RangeError("decimals: 0 to 9");
      return w
        .byte(32, s.length)
        .bytes(s)
        .byte(op.decimals)
        .number(op.cap)
        .option(maybe(op.metadata, id32))
        .number(op.initial)
        .option(maybe(op.minter, decodeAddress))
        .finish();
    }
    case "transfer_asset":
      return outputs(w.byte(33).flag(op.approved).bytes(id32(op.asset)), op.outputs).finish();
    case "mint":
      return w.byte(34).flag(op.approved).bytes(id32(op.asset)).bytes(decodeAddress(op.to)).number(op.amount).finish();
    case "burn":
      return w.byte(35).flag(op.approved).bytes(id32(op.asset)).number(op.amount).finish();
    case "set_minter":
      return w
        .byte(36)
        .flag(op.approved)
        .bytes(id32(op.asset))
        .option(maybe(op.minter, decodeAddress))
        .finish();
    case "accept_minter":
      return w.byte(37).bytes(id32(op.asset)).finish();
    case "close_asset":
      return w.byte(38).bytes(id32(op.asset)).finish();
  }
}

export const isApproved = (op: Operation): boolean => "approved" in op && op.approved === true;

/** Signatures besides the sender's: the recovery key first, the sponsor last. */
export const cosigners = (body: Body): number => Number(isApproved(body.op)) + Number(Boolean(body.sponsor));

export const operationId = (body: Body, chain: string): string =>
  toHex(hash("QUACO/TXID/V1", id32(chain), encodeBody(body)));

export const signingMessage = (body: Body, chain: string, tag: string): Uint8Array =>
  message(tag, id32(chain), encodeBody(body));

export function assetId(chain: string, issuer: string, sequence: Amount): string {
  return toHex(hash("QUACO/ASSET/V1", id32(chain), decodeAddress(issuer), new Writer().number(sequence).finish()));
}

/** The id of a mandate: the owner's sequence in the operation that grants it. */
export function mandateId(chain: string, owner: string, sequence: Amount): string {
  return toHex(hash("QUACO/MANDATE/V1", id32(chain), decodeAddress(owner), new Writer().number(sequence).finish()));
}

export const holdingId = (asset: string, owner: string): string =>
  toHex(hash("QUACO/HOLDING/V1", id32(asset), decodeAddress(owner)));

/** Bytes on the wire. The key travels only in the first operation of an account. */
export const sizeOf = (body: Body, withKey: boolean): number =>
  encodeBody(body).length + 1 + (withKey ? 1 + PUBLIC_KEY_BYTES : 0) + SIGNATURE_BYTES * (1 + cosigners(body));

const writes = (op: Operation): number => {
  switch (op.type) {
    case "pay":
      return 2 + op.outputs.length;
    case "transfer_asset":
      return 2 + 2 * op.outputs.length;
    case "agent_pay":
      return 3 + 2 * op.outputs.length;
    case "grant_mandate":
    case "create_asset":
    case "burn":
      return 3;
    case "mint":
      return 4;
    default:
      return 2;
  }
};

/** Fee in uquaco under the current test tariff. */
export const feeOf = (body: Body, withKey: boolean): bigint =>
  toU64(1000 + sizeOf(body, withKey) + 500 * (1 + cosigners(body)) + 250 * writes(body.op));
