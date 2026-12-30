import { type Network, QuacoError } from "./client.ts";
import { type Amount, toU64 } from "./codec.ts";
import {
  HEADER_REQUIRED,
  HEADER_RESPONSE,
  HEADER_SIGNATURE,
  MAX_HEADER,
  NATIVE,
  type Offer,
  type PaymentPayload,
  type PaymentRequired,
  type Settlement,
  checkOffer,
  fromBase64,
  fromHeader,
  networkId,
  orderReference,
  toBase64,
  toHeader,
} from "./http402.ts";
import { type Operation, operationId } from "./operation.ts";
import type { Wallet } from "./wallet.ts";

/** One signed payment. It is stored before it is sent, so a crash cannot lead to a second one. */
export type Purchase = {
  method: string;
  url: string;
  headers: [string, string][];
  body: string;
  /** Value of the `PAYMENT-SIGNATURE` header. */
  payment: string;
  operation: string;
  amount: string;
  asset: string;
  payTo: string;
  /** After a block later than this the payment can no longer happen. */
  validUntil: number;
  signedAt: number;
  /** The answer has arrived once. The record stays, so the same purchase is never paid again. */
  paid?: boolean;
};

/** Must be on a disk for real use. Only one `Payer` may use a journal and an agent key at a time. */
export interface Journal {
  get(id: string): Promise<Purchase | null>;
  put(id: string, p: Purchase): Promise<void>;
  delete(id: string): Promise<void>;
}

/** For tests. It forgets unfinished payments on a restart. */
export class MemoryJournal implements Journal {
  readonly #all = new Map<string, Purchase>();
  async get(id: string): Promise<Purchase | null> {
    return this.#all.get(id) ?? null;
  }
  async put(id: string, p: Purchase): Promise<void> {
    this.#all.set(id, p);
  }
  async delete(id: string): Promise<void> {
    this.#all.delete(id);
  }
}

export type PayerOptions = {
  client: Network;
  /** The agent's own key. */
  wallet: Wallet;
  /** The mandate to pay from. Without it the agent's own balance pays. */
  mandate?: string;
  journal: Journal;
  /** The most for one request, in units of the asset. Checked before signing. */
  maxAmount: Amount;
  fetch?: typeof fetch;
};

/**
 * The payment did not lead to an answer. `code` is a code of the network or the shop.
 * `mayStillHappen` means: call `fetch` again with the same `purchase` and nothing is paid twice.
 */
export class PaymentError extends Error {
  readonly code: string;
  readonly purchase: string;
  readonly mayStillHappen: boolean;
  constructor(code: string, purchase: string, mayStillHappen: boolean) {
    super(code);
    this.name = "PaymentError";
    this.code = code;
    this.purchase = purchase;
    this.mayStillHappen = mayStillHappen;
  }
}

export type PaidResponse = { response: Response; settlement: Settlement | null };

const now = () => Math.floor(Date.now() / 1000);
/** Not awaited: cancelling one of two copies of a body waits for the other copy. */
const drop = (r: Response) => void r.body?.cancel().catch(() => {});
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Makes HTTP requests and pays for them when the shop asks and the price is within the limits. */
export class Payer {
  readonly #o: PayerOptions;
  #last: Promise<unknown> = Promise.resolve();

  constructor(o: PayerOptions) {
    this.#o = o;
  }

  /**
   * `purchase` names one thing to buy. The same name never pays twice: an unfinished payment is
   * continued with the same signed bytes, and a finished one asks for the same answer again as long as
   * the shop keeps it. Use a new name to buy again. Purchases run one after another, because all payments of
   * an account share one sequence.
   */
  fetch(purchase: string, input: string | URL, init: RequestInit = {}): Promise<PaidResponse> {
    const run = this.#last.then(() => this.#fetch(purchase, new Request(input, init)));
    this.#last = run.catch(() => {});
    return run;
  }

  async #fetch(id: string, request: Request): Promise<PaidResponse> {
    const { journal } = this.#o;
    const call = this.#o.fetch ?? fetch;
    const body = new Uint8Array(await request.clone().arrayBuffer());
    const old = await journal.get(id);
    if (old) {
      if (old.url !== request.url || old.method !== request.method || old.body !== toBase64(body)) {
        throw new Error("this purchase was made for another request");
      }
      if (old.paid || (await this.#outcome(old)) !== "impossible") return this.#deliver(id, old);
      await journal.delete(id);
    }
    const first = await call(request);
    if (first.status !== 402) return { response: first, settlement: null };
    const header = first.headers.get(HEADER_REQUIRED);
    drop(first);
    if (!header) throw new PaymentError("no_offer", id, false);
    const required: PaymentRequired = fromHeader(header);
    if (required.x402Version !== 2 || required.resource?.url !== request.url) {
      throw new PaymentError("offer_for_another_request", id, false);
    }
    const p = await this.#sign(id, request, body, required);
    await journal.put(id, p);
    return this.#deliver(id, p);
  }

  async #sign(id: string, request: Request, body: Uint8Array, required: PaymentRequired): Promise<Purchase> {
    const { client, wallet, maxAmount } = this.#o;
    const chain = await client.chain();
    const mandate = this.#o.mandate === undefined ? null : await client.mandate(this.#o.mandate, wallet.address);
    if (this.#o.mandate !== undefined && !mandate) throw new PaymentError("NO_MANDATE", id, false);
    // With a mandate the asset is fixed. Without one the agent pays only in QUACO.
    const asset = mandate?.asset ?? NATIVE;
    const fits = (o: Offer) => {
      try {
        return checkOffer(o).network === networkId(chain) && o.asset === asset && o.extra.expires > now() + 10;
      } catch {
        return false;
      }
    };
    const offer = required.accepts.find(fits);
    if (!offer) throw new PaymentError("no_suitable_offer", id, false);
    if (toU64(offer.amount) > toU64(maxAmount)) throw new PaymentError("price_too_high", id, false);
    const reference = orderReference(chain, offer, request.method, request.url, body);
    const outputs = [{ to: offer.payTo, amount: offer.amount, reference }];
    const op: Operation = mandate
      ? { type: "agent_pay", mandate: mandate.mandate, outputs }
      : { type: "pay", outputs };
    const signedAt = now();
    const ttl = Math.max(1, Math.min(offer.maxTimeoutSeconds, 120, offer.extra.expires - signedAt - 1));
    const built = await client.build(wallet, op, { ttl }).catch((e) => {
      throw e instanceof QuacoError ? new PaymentError(e.code, id, false) : e;
    });
    const signed = wallet.signOperation(built.body, chain, built.withKey);
    const payload: PaymentPayload = {
      x402Version: 2,
      accepted: offer,
      payload: { operation: toBase64(signed.encode()) },
    };
    const payment = toHeader(payload);
    // The first operation of an account carries its key and does not fit into a header.
    if (payment.length > MAX_HEADER) throw new PaymentError("key_not_registered", id, false);
    return {
      method: request.method,
      url: request.url,
      headers: [...request.headers],
      body: toBase64(body),
      payment,
      operation: operationId(built.body, chain),
      amount: offer.amount,
      asset,
      payTo: offer.payTo,
      validUntil: Number(built.body.validUntil),
      signedAt,
    };
  }

  /** Sends the same bytes until there is an answer or the payment can no longer happen. */
  async #deliver(id: string, p: Purchase): Promise<PaidResponse> {
    const call = this.#o.fetch ?? fetch;
    const headers = new Headers(p.headers);
    headers.set(HEADER_SIGNATURE, p.payment);
    const body = fromBase64(p.body);
    let code = "no_answer";
    for (let wait = 500; ; wait = Math.min(wait * 2, 5000)) {
      // A paid request must not follow a redirect to another shop.
      const init = { method: p.method, headers, redirect: "error" as const, ...(body.length > 0 && { body: body as Uint8Array<ArrayBuffer> }) };
      const response = await call(p.url, { ...init, signal: AbortSignal.timeout(150_000) }).catch(() => null);
      const header = response?.headers.get(HEADER_RESPONSE);
      const settlement: Settlement | null = header ? fromHeader(header) : null;
      if (response && settlement?.success && settlement.transaction === p.operation) {
        if (!p.paid) await this.#o.journal.put(id, { ...p, paid: true });
        return { response, settlement };
      }
      if (response) {
        code = settlement?.errorReason ?? `http_${response.status}`;
        drop(response);
      }
      // The shop may be wrong or lie. Only the network says whether the payment happened.
      const outcome = p.paid ? "paid" : await this.#outcome(p).catch(() => "open" as const);
      if (outcome === "impossible") {
        await this.#o.journal.delete(id);
        throw new PaymentError(code, id, false);
      }
      const refused = settlement !== null && !settlement.success && code !== "settlement_pending";
      if (refused || now() > p.validUntil + 30) {
        throw new PaymentError(outcome === "paid" ? `paid_not_delivered: ${code}` : code, id, true);
      }
      await pause(wait);
    }
  }

  async #outcome(p: Purchase): Promise<"paid" | "impossible" | "open"> {
    const { client } = this.#o;
    // The order matters: first the time of the last block, then the search up to a block at least as late.
    const { time } = await client.capabilities();
    const found = await client.find(p.operation, p.signedAt - 60);
    if (found) return found.error ? "impossible" : "paid";
    return time > p.validUntil ? "impossible" : "open";
  }
}
