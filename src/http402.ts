/**
 * QPQRC-402: paying for an HTTP request, compatible with the messages of x402 version 2.
 * This file has what both sides share. The shop uses `paywall`, the agent uses `Payer`.
 */
import { decodeAddress } from "./address.ts";
import { Writer, fromHex, hash, toHex, toU64, utf8 } from "./codec.ts";

export const HEADER_REQUIRED = "PAYMENT-REQUIRED";
export const HEADER_SIGNATURE = "PAYMENT-SIGNATURE";
export const HEADER_RESPONSE = "PAYMENT-RESPONSE";
/** Some HTTP clients and servers refuse a longer header value. */
export const MAX_HEADER = 8190;
/** How the asset QUACO is written. Tokens use their 64-digit id. */
export const NATIVE = "QUACO";

export type Resource = { url: string; description?: string; mimeType?: string };

/** One way to pay, an entry of `accepts`. */
export type Offer = {
  scheme: "exact";
  network: string;
  /** Smallest units, as a string. */
  amount: string;
  asset: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: {
    paymentFlow: "upfront";
    /** 1 to 64 characters `A–Z a–z 0–9 _ . : -`, unique in the shop. */
    order: string;
    /** Unix time in seconds. The payment must not be able to enter a later block. */
    expires: number;
  };
};

export type PaymentRequired = { x402Version: 2; error?: string; resource: Resource; accepts: Offer[] };
export type PaymentPayload = {
  x402Version: 2;
  resource?: Resource;
  accepted: Offer;
  /** The complete signed operation in base64. */
  payload: { operation: string };
};
export type Settlement = {
  success: boolean;
  /** Id of the operation. Empty if none was sent. */
  transaction: string;
  network: string;
  payer?: string;
  amount?: string;
  errorReason?: string;
};

/**
 * The network as a CAIP-2 id. The reference may have only 32 characters, so it is the first half of the
 * chain hash. The namespace `quaco` is not registered. The operation itself is signed for the full hash.
 */
export const networkId = (chain: string): string => `quaco:${toHex(fromHex(chain, 32)).slice(0, 32)}`;

export const bodyDigest = (body: Uint8Array): Uint8Array => hash("QUACO/HTTP-BODY/V1", body);

/**
 * The payment reference that ties one payment to one order, price, shop and HTTP request. The shop
 * and the agent compute it on their own. It contains no personal data, only a hash.
 */
export function orderReference(chain: string, offer: Offer, method: string, url: string, body: Uint8Array): string {
  const w = new Writer();
  const text = (s: string) => {
    const b = utf8(s);
    w.number(b.length).bytes(b);
  };
  text(offer.extra.order);
  w.number(offer.extra.expires)
    .bytes(decodeAddress(offer.payTo))
    .option(offer.asset === NATIVE ? null : fromHex(offer.asset, 32))
    .number(offer.amount);
  text(method.toUpperCase());
  text(url);
  return toHex(hash("QUACO/ORDER/V1", fromHex(chain, 32), w.bytes(bodyDigest(body)).finish()));
}

const ORDER = /^[A-Za-z0-9_.:-]{1,64}$/;

/** Throws if the offer is not one that this standard describes. */
export function checkOffer(o: Offer): Offer {
  const good =
    o.scheme === "exact" &&
    o.extra?.paymentFlow === "upfront" &&
    typeof o.amount === "string" &&
    toU64(o.amount) > 0n &&
    typeof o.extra.order === "string" &&
    ORDER.test(o.extra.order) &&
    Number.isSafeInteger(o.extra.expires) &&
    Number.isSafeInteger(o.maxTimeoutSeconds);
  if (!good) throw new Error("not an offer that this standard describes");
  decodeAddress(o.payTo);
  if (o.asset !== NATIVE) fromHex(o.asset, 32);
  return o;
}

export function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 4096) s += String.fromCharCode(...bytes.subarray(i, i + 4096));
  return btoa(s);
}

export const fromBase64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export const toHeader = (value: object): string => toBase64(utf8(JSON.stringify(value)));

export const fromHeader = (value: string): any =>
  JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fromBase64(value)));

