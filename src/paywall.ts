import { type Network, QuacoError } from "./client.ts";
import { type Amount, toU64 } from "./codec.ts";
import { type Signed, decodeSigned } from "./decode.ts";
import {
  HEADER_REQUIRED,
  HEADER_RESPONSE,
  HEADER_SIGNATURE,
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
  toHeader,
} from "./http402.ts";
import { operationId } from "./operation.ts";

/** What the shop remembers about an order. Bodies are kept so that a lost answer can be sent again. */
export type Order = {
  /** The one operation that may pay for this order. */
  operation: string;
  /** Unix time in seconds after which the record may be deleted. */
  keepUntil: number;
  settlement?: Settlement;
  response?: { status: number; headers: [string, string][]; body: Uint8Array };
};

/**
 * Must survive a restart of the shop, otherwise a payment made just before it may be delivered twice.
 * `claim` must be atomic for all processes of the shop.
 */
export interface Orders {
  /** Stores the record if the order has none. Returns the record that is stored now. */
  claim(order: string, record: Order): Promise<Order>;
  save(order: string, record: Order): Promise<void>;
  release(order: string): Promise<void>;
}

/** For tests and one process. It forgets everything on a restart. */
export class MemoryOrders implements Orders {
  readonly #records = new Map<string, Order>();

  async claim(order: string, record: Order): Promise<Order> {
    const now = Date.now() / 1000;
    for (const [k, r] of this.#records) if (r.keepUntil < now) this.#records.delete(k);
    const old = this.#records.get(order);
    if (!old) this.#records.set(order, record);
    return old ?? record;
  }

  async save(order: string, record: Order): Promise<void> {
    this.#records.set(order, record);
  }

  async release(order: string): Promise<void> {
    this.#records.delete(order);
  }
}

export type Price = { amount: Amount; asset?: string; description?: string; mimeType?: string };

export type PaywallOptions = {
  client: Network;
  payTo: string;
  /** The price of this request. `null` means that it is free. */
  price: (request: Request) => Price | null | Promise<Price | null>;
  /** Runs only after the payment is final. If it throws, the agent may ask again without paying again. */
  handler: (request: Request, paid: Settlement | null) => Response | Promise<Response>;
  orders: Orders;
  /** The address that agents use, if the server sees another one behind a proxy. */
  url?: (request: Request) => string;
  /** Seconds that an offer stays open. Default 300. */
  offerSeconds?: number;
  /** Seconds that a paid answer can be asked for again. Default one day. */
  keepSeconds?: number;
};

const now = () => Math.floor(Date.now() / 1000);
const GONE = ["BAD_SEQUENCE", "EXPIRED", "NO_ACCOUNT"];
const quiet = { "cache-control": "no-store" };

/**
 * Puts a price on HTTP requests. The order of work is: check, settle on the network, wait for the
 * final block, then deliver. Repeating the same paid request returns the same answer.
 */
export function paywall(o: PaywallOptions): (request: Request) => Promise<Response> {
  const busy = new Map<string, { id: string; task: Promise<Response> }>();
  const seconds = o.offerSeconds ?? 300;

  const offer = async (chain: string, price: Price): Promise<Offer> =>
    checkOffer({
      scheme: "exact",
      network: networkId(chain),
      amount: toU64(price.amount).toString(),
      asset: price.asset ?? NATIVE,
      payTo: o.payTo,
      maxTimeoutSeconds: 120,
      extra: { paymentFlow: "upfront", order: crypto.randomUUID(), expires: now() + seconds },
    });

  const refuse = async (request: Request, chain: string, price: Price, url: string, s: Settlement) => {
    const { description, mimeType } = price;
    const required: PaymentRequired = {
      x402Version: 2,
      error: s.errorReason ?? "PAYMENT-SIGNATURE header is required",
      resource: { url, ...(description && { description }), ...(mimeType && { mimeType }) },
      accepts: [await offer(chain, price)],
    };
    const headers: Record<string, string> = { ...quiet, [HEADER_REQUIRED]: toHeader(required) };
    if (request.headers.has(HEADER_SIGNATURE)) headers[HEADER_RESPONSE] = toHeader(s);
    return Response.json({ error: required.error }, { status: 402, headers });
  };

  return async (request) => {
    const price = await o.price(request);
    if (price === null) return o.handler(request, null);
    const chain = await o.client.chain();
    const url = o.url?.(request) ?? request.url;
    const none: Settlement = { success: false, transaction: "", network: networkId(chain) };
    const header = request.headers.get(HEADER_SIGNATURE);
    if (header === null) return refuse(request, chain, price, url, none);

    let payment: PaymentPayload, bytes: Uint8Array, signed: Signed;
    try {
      payment = fromHeader(header);
      if (payment.x402Version !== 2) throw new Error("another version");
      checkOffer(payment.accepted);
      bytes = fromBase64(payment.payload.operation);
      signed = decodeSigned(bytes);
    } catch {
      return Response.json({ error: "invalid_payload" }, { status: 400, headers: quiet });
    }
    const accepted = payment.accepted;
    const { order } = accepted.extra;
    const id = operationId(signed.body, chain);
    const failed = (errorReason: string, transaction = "") =>
      refuse(request, chain, price, url, { ...none, errorReason, transaction });
    const body = new Uint8Array(await request.clone().arrayBuffer());
    const reference = orderReference(chain, accepted, request.method, url, body);
    const problem = mismatch(o.payTo, chain, accepted, signed, reference, seconds);
    if (problem) return failed(problem);

    // One payment at a time for each order. A second copy of the request waits for the first one.
    const running = busy.get(order);
    if (running) {
      return running.id === id ? (await running.task).clone() : failed("duplicate_order");
    }
    const work = async (): Promise<Response> => {
      const fresh: Order = { operation: id, keepUntil: Number(signed.body.validUntil) + (o.keepSeconds ?? 86_400) };
      const record = await o.orders.claim(order, fresh);
      if (record.operation !== id) return failed("duplicate_order");
      if (!record.settlement) {
        // The price may change while a paid order is on its way, so it is compared only before paying.
        const current = toU64(price.amount) === toU64(accepted.amount) && (price.asset ?? NATIVE) === accepted.asset;
        const s = await settle(o.client, bytes, signed, accepted, none, current, seconds);
        if (!s.success) {
          if (s.errorReason !== "settlement_pending") await o.orders.release(order);
          return refuse(request, chain, price, url, s);
        }
        record.settlement = s;
        await o.orders.save(order, record);
      }
      if (!record.response) {
        const r = await o.handler(request, record.settlement);
        const content = new Uint8Array(await r.arrayBuffer());
        record.response = { status: r.status, headers: [...r.headers], body: content };
        await o.orders.save(order, record);
      }
      const headers = new Headers(record.response.headers);
      headers.set(HEADER_RESPONSE, toHeader(record.settlement));
      headers.set("cache-control", "no-store");
      return new Response(record.response.body as Uint8Array<ArrayBuffer>, { status: record.response.status, headers });
    };
    const task = work();
    busy.set(order, { id, task });
    try {
      return (await task).clone();
    } finally {
      busy.delete(order);
    }
  };
}

/** Everything that can be checked without sending the payment. Returns the reason of a refusal. */
function mismatch(
  payTo: string,
  chain: string,
  offer: Offer,
  { body }: Signed,
  reference: string,
  seconds: number,
): string | null {
  if (offer.network !== networkId(chain)) return "invalid_network";
  if (offer.payTo !== payTo) return "invalid_recipient";
  const { op } = body;
  if (op.type !== "agent_pay" && op.type !== "transfer_asset" && op.type !== "pay") return "invalid_payload";
  const [out, ...more] = op.outputs;
  if (!out || more.length > 0 || out.to !== offer.payTo) return "invalid_recipient";
  if (toU64(out.amount) !== toU64(offer.amount)) return "invalid_amount";
  if (out.reference !== reference) return "invalid_reference";
  const { expires } = offer.extra;
  if (toU64(body.validUntil) > BigInt(expires) || expires > now() + seconds) return "invalid_expiry";
  return null;
}

async function settle(
  client: Network,
  bytes: Uint8Array,
  signed: Signed,
  offer: Offer,
  none: Settlement,
  current: boolean,
  seconds: number,
): Promise<Settlement> {
  const validUntil = Number(signed.body.validUntil);
  const id = operationId(signed.body, await client.chain());
  const { op } = signed.body;
  const mandate = op.type === "agent_pay" ? await client.mandate(op.mandate, signed.body.sender) : null;
  const payer = op.type === "agent_pay" ? mandate?.owner : signed.body.sender;
  const asset = op.type === "transfer_asset" ? op.asset : (mandate?.asset ?? NATIVE);
  const paid: Settlement = {
    ...none,
    success: true,
    transaction: id,
    amount: offer.amount,
    ...(payer !== undefined && { payer }),
  };
  const failed = (errorReason: string, transaction = ""): Settlement => ({ ...none, errorReason, transaction });
  // Already in a block: the shop lost its record, or the agent sent the payment on its own.
  // Such an operation is refused now with one of these codes, so only they are worth the search.
  const known = async (code: string) => {
    const r = GONE.includes(code) ? await client.find(id, offer.extra.expires - seconds) : null;
    if (r) return r.error ? failed(r.error, id) : paid;
    return failed(code);
  };
  if (op.type === "agent_pay" && !mandate) return failed("NO_MANDATE");
  if (asset !== offer.asset) return failed("invalid_asset");
  try {
    if (now() > validUntil) return await known("EXPIRED");
    if (!current) return failed("price_changed");
    // The daily limits may refuse now what the network would accept later. The shop does not wait for that.
    const quote = await client.simulate?.(bytes).catch((e) => e as Error);
    if (quote instanceof Error) {
      if (!(quote instanceof QuacoError)) throw quote;
      return await known(quote.code);
    }
    if (quote?.error) return failed(quote.error);
    const sent = await client.broadcastBytes(bytes, signed.body).catch((e) => e as Error);
    if (sent instanceof QuacoError && !sent.code.startsWith("HTTP_")) return await known(sent.code);
    if (sent instanceof Error) throw sent;
    await client.wait(sent);
    return paid;
  } catch (e) {
    if (e instanceof QuacoError && e.code === "NOT_INCLUDED") return failed("EXPIRED", id);
    if (e instanceof QuacoError && e.code !== "TIMEOUT" && !e.code.startsWith("HTTP_")) return failed(e.code, id);
    // No answer from the node: the payment may still happen, so nothing is released.
    return failed("settlement_pending", id);
  }
}
