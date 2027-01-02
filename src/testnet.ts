import { type Amount, toU64 } from "./codec.ts";
import {
  type Account,
  type Asset,
  type BuildOptions,
  type Holding,
  type Mandate,
  type Network,
  type Pending,
  QuacoError,
  type Receipt,
} from "./client.ts";
import { type Body, type GrantMandate, type Operation, feeOf, isApproved, mandateId, operationId } from "./operation.ts";
import { toBase64 } from "./http402.ts";
import type { Wallet } from "./wallet.ts";

export type TestnetOptions = {
  url?: string;
  /** The name that the gateway shows for its network. */
  name?: string;
  /** Hash of the network in hex. It is part of every signature, so an operation is valid only there. */
  chain?: string;
  /** Milliseconds between two questions about a payment. The gateway allows 120 requests a minute. */
  interval?: number;
};
export type TestnetStatus = {
  online: boolean;
  height: number;
  /** Time of the last block, Unix seconds. An idle network makes one block a minute. */
  time: number;
  accountDeposit: bigint;
  holdingDeposit: bigint;
};
/** A signed operation. Store it before `submit` to be able to repeat or find it after a crash. */
export type Prepared = { id: string; bytes: Uint8Array; validUntil: number };
type Terms = Pick<Mandate, "mandate" | "owner" | "asset">;
export type SendState = {
  status: "unknown" | "pending" | "sent" | "confirmed" | "rejected" | "failed";
  height: number | null;
  error: string | null;
  /** Time of the last block that the gateway knows. */
  time: number;
};

const ACCEPTED = ["pay", "transfer_asset", "grant_mandate", "revoke_mandate", "agent_pay"];
/** Deposit for a mandate, returned when it ends. The gateway does not tell it. */
const MANDATE_DEPOSIT = 50_000n;
const DAY = 86_400;
/** Under a fixed limit in QUACO tokens use this share, in percent. */
const TOKEN_LIMIT = { percent: 10 };
const sumOf = (op: { outputs: { amount: Amount }[] }) => op.outputs.reduce((n, x) => n + toU64(x.amount), 0n);

/** Whether the daily limit of the account lets `amount` go without the recovery key. The same rule as in the nodes. */
function allowed(limit: any, window: any, balance: bigint, amount: bigint, now: number): boolean {
  if (limit.percent === 100) return true;
  const fresh = !window?.start || now >= window.start + DAY;
  const most = limit.percent === undefined ? BigInt(limit.amount) : ((fresh ? balance : BigInt(window.base)) * BigInt(limit.percent)) / 100n;
  return amount + (fresh ? 0n : BigInt(window.spent)) <= most;
}
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const deposited = (deposit: any) => (deposit ? { payer: deposit.payer, amount: BigInt(deposit.amount) } : null);

/**
 * The public test network through https://explorer.quaco.io, without a node. It accepts payments in QUACO, transfers of
 * existing tokens and the payments of AI agents (QPQRC-401), one signature each. Everything else needs a node and `Client`.
 * For Node.js and servers: browsers block these requests from other websites.
 */
export class Testnet implements Network {
  readonly url: string;
  readonly name: string;
  readonly #chain: string;
  readonly #interval: number;
  readonly #mandates = new Map<string, Terms>();
  #checked = false;

  constructor(o: TestnetOptions = {}) {
    this.url = (o.url ?? "https://explorer.quaco.io").replace(/\/+$/, "");
    this.name = o.name ?? "quaco-core-test-1";
    this.#chain = o.chain ?? "d24bd2cbddba0d6744913628918e65aac240e9acd2941c958d09aa23dbe37ac6";
    this.#interval = o.interval ?? 2000;
  }

  async #call(path: string, body?: object): Promise<any> {
    const post = body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
    const r = await fetch(`${this.url}/api/${path}`, { ...post, signal: AbortSignal.timeout(10_000) });
    const json: any = await r.json().catch(() => ({}));
    // After an internal error it is not known whether the gateway took the operation.
    if (!r.ok) throw new QuacoError(!json.error || json.error === "INTERNAL" ? `HTTP_${r.status}` : json.error);
    return json;
  }

  async chain(): Promise<string> {
    return this.#chain;
  }

  async capabilities(): Promise<{ time: number }> {
    return this.status();
  }

  async status(): Promise<TestnetStatus> {
    const s = await this.#call("status");
    if (s.chain !== this.name) throw new QuacoError("OTHER_CHAIN");
    this.#checked = true;
    return {
      online: s.online,
      height: s.height,
      time: s.time,
      accountDeposit: BigInt(s.platform?.account_deposit ?? 0),
      holdingDeposit: BigInt(s.platform?.holding_deposit ?? 0),
    };
  }

  async #account(address: string): Promise<any> {
    return (await this.#call(`address/${address}`)).account;
  }

  async account(address: string): Promise<Account> {
    const a = await this.#account(address);
    return {
      address,
      exists: a !== null,
      balance: BigInt(a?.balance ?? 0),
      sequence: BigInt(a?.sequence ?? 0),
      hasKey: a?.has_key ?? false,
      hasRecovery: Boolean(a?.recovery),
      deposit: deposited(a?.deposit),
      entries: a?.entries ?? 0,
    };
  }

  async holdings(owner: string): Promise<Holding[]> {
    const a = await this.#account(owner);
    return (a?.tokens ?? []).map((t: any) => ({ asset: t.asset, owner, amount: BigInt(t.amount) }));
  }

  /** `null` if there is no such token or it was closed. */
  async asset(id: string): Promise<Asset | null> {
    const a = await this.#call(`asset/${id}`).catch((e) => {
      if (e instanceof QuacoError && e.code === "NOT_FOUND") return null;
      throw e;
    });
    if (!a || a.closed) return null;
    const next = a.next_minter;
    return {
      asset: a.asset,
      issuer: a.issuer,
      symbol: a.symbol,
      decimals: a.decimals,
      cap: BigInt(a.cap),
      supply: BigInt(a.supply),
      metadata: a.metadata,
      minter: a.minter,
      nextMinter: next && { address: next.address, effectiveAt: next.effective_at },
      deposit: deposited(a.deposit)!,
    };
  }

  /** 10 test coins once a day for an address. Returns when they are in a final block. */
  async requestCoins(address: string): Promise<{ id: string }> {
    const { id } = await this.#call("faucet", { address });
    const end = Date.now() + 10 * 60_000;
    while (Date.now() < end) {
      await pause(this.#interval);
      const r = await this.#patient(`faucet/${id}`);
      if (r?.status === "sent") return { id: r.tx.toLowerCase() };
      if (r?.status === "failed") throw new QuacoError("FAUCET_FAILED");
    }
    throw new QuacoError("TIMEOUT");
  }

  /**
   * Owner and asset of a mandate, from the last operations of the agent. They never change. Whether the mandate is still
   * valid is decided by the nodes when a payment arrives.
   */
  async mandate(id: string, agent: string): Promise<Terms | null> {
    const known = this.#mandates.get(id);
    if (known) return known;
    const { txs } = await this.#call(`address/${agent}`);
    const likely = txs.filter((t: any) => t.code === 0 && ["grant_mandate", "agent_pay"].includes(t.type));
    // Usually the newest one. The limit keeps a stranger from using up the requests of a shop.
    for (const t of likely.slice(0, 10)) {
      const { sender, op } = await this.#call(`tx/${t.hash}`);
      if (op?.detail?.mandate !== id) continue;
      const terms = { mandate: id, owner: op.detail.owner ?? sender, asset: op.detail.asset };
      this.#mandates.set(id, terms);
      return terms;
    }
    return null;
  }

  /** The most uquaco that the new records of the operation can cost as a deposit. */
  async #deposit(sender: Wallet, op: Operation): Promise<bigint> {
    if (op.type === "revoke_mandate") return 0n;
    const { accountDeposit, holdingDeposit } = await this.status();
    if (op.type === "grant_mandate") {
      return MANDATE_DEPOSIT + ((await this.#account(op.agent)) ? 0n : accountDeposit);
    }
    if (!("outputs" in op)) return 0n;
    let asset = op.type === "transfer_asset" ? op.asset : null;
    if (op.type === "agent_pay") {
      const mandate = await this.mandate(op.mandate, sender.address);
      if (!mandate) throw new QuacoError("NO_MANDATE");
      asset = mandate.asset;
    }
    let sum = 0n;
    for (const to of new Set(op.outputs.map((x) => x.to))) {
      const a = await this.#account(to);
      if (!a) sum += accountDeposit;
      if (asset !== null && !a?.tokens?.some((t: any) => t.asset === asset)) sum += holdingDeposit;
    }
    return sum;
  }

  /**
   * Refuses what the nodes would keep without an answer until it expires: too little QUACO, or more than the daily limit
   * of an account with a recovery key. For tokens it also saves the fee of an operation that cannot succeed.
   */
  #affordable(account: any, body: Body, withKey: boolean, deposit: bigint): void {
    const now = Math.floor(Date.now() / 1000), { op } = body, balance = BigInt(account.balance) - feeOf(body, withKey), recovery = account.security?.recovery;
    const paid = op.type === "pay" ? sumOf(op) : 0n;
    if (balance < paid + deposit) throw new QuacoError("INSUFFICIENT_FUNDS");
    // The deposit of a mandate stays with the owner, so it does not count as spent.
    const spent = paid + deposit - (op.type === "grant_mandate" ? MANDATE_DEPOSIT : 0n), limit = recovery?.limit;
    const window = recovery && { start: recovery.window_start, base: recovery.window_base, spent: recovery.spent };
    if (limit && spent > 0n && !allowed(limit, window, balance, spent, now)) throw new QuacoError("LIMIT_EXCEEDED");
    // The gateway lists only the first tokens of an account. About the others the nodes decide.
    const held = op.type === "transfer_asset" && account.tokens?.find((t: any) => t.asset === op.asset);
    if (op.type !== "transfer_asset" || !held) return;
    const units = BigInt(held.amount), share = limit?.percent === undefined ? TOKEN_LIMIT : limit;
    if (units < sumOf(op)) throw new QuacoError("INSUFFICIENT_FUNDS");
    if (limit && !allowed(share, held.window, units, sumOf(op), now)) throw new QuacoError("LIMIT_EXCEEDED");
  }

  /** Builds an unsigned operation. Its fee and deposit are the most that the payer agrees to. */
  async build(sender: Wallet, op: Operation, o: BuildOptions = {}): Promise<{ body: Body; withKey: boolean }> {
    if (!ACCEPTED.includes(op.type)) throw new Error(`the gateway accepts only ${ACCEPTED.join(", ")}`);
    if (o.sponsor || isApproved(op)) throw new Error("the gateway does not accept a second signature");
    if (!this.#checked) await this.status();
    const account = await this.#account(sender.address);
    if (!account) throw new QuacoError("NO_ACCOUNT");
    const next = BigInt(account.sequence), sequence = toU64(o.sequence ?? next);
    const withKey = !account.has_key && sequence === next;
    const deposit = o.maxDeposit === undefined ? await this.#deposit(sender, op) : toU64(o.maxDeposit);
    const validUntil = Math.floor(Date.now() / 1000) + (o.ttl ?? 120);
    const body: Body = { sender: sender.address, sequence, maxFee: 1n << 40n, validUntil, op };
    // A payment has one limit for the fee and the deposit, the other operations have two.
    if (op.type !== "pay") body.maxDeposit = deposit;
    body.maxFee = o.maxFee ?? feeOf(body, withKey) + (op.type === "pay" ? deposit : 0n);
    // An agent spends the owner's money, and an operation that waits for an earlier one meets another balance.
    // A limit for the deposit that the caller has set may be higher than the deposit itself.
    if (op.type !== "agent_pay" && sequence === next) this.#affordable(account, body, withKey, o.maxDeposit === undefined ? deposit : 0n);
    return { body, withKey };
  }

  /** Builds and signs. Nothing is sent yet. */
  async prepare(sender: Wallet, op: Operation, o: Omit<BuildOptions, "sponsor"> = {}): Promise<Prepared> {
    const { body, withKey } = await this.build(sender, op, o);
    const bytes = sender.signOperation(body, this.#chain, withKey).encode();
    return { id: operationId(body, this.#chain), bytes, validUntil: Number(body.validUntil) };
  }

  /** Safe to repeat with the same operation: it can be executed only once. */
  async submit(p: Prepared): Promise<void> {
    if (!this.#checked) await this.status();
    await this.#call("send", { tx: toBase64(p.bytes), hash: p.id.toUpperCase() });
  }

  /** The same for an operation that arrived as bytes from somebody else. */
  async broadcastBytes(bytes: Uint8Array, body: Body): Promise<Pending> {
    const p = { id: operationId(body, this.#chain), bytes, validUntil: Number(body.validUntil) };
    await this.submit(p);
    return { id: p.id, from: 0, validUntil: p.validUntil };
  }

  /** `null` means that no block known to the gateway has it. */
  async find(id: string): Promise<{ error: string | null } | null> {
    const { status, error } = await this.state(id);
    return status === "confirmed" || status === "failed" ? { error } : null;
  }

  async state(id: string): Promise<SendState> {
    const s = await this.#call(`send/${id.toUpperCase()}`);
    return { status: s.status, height: s.block, error: s.error, time: s.time };
  }

  /** `null` if the gateway cannot answer now, for example after a lost connection. */
  async #patient(path: string): Promise<any> {
    return this.#call(path).catch((e) => {
      if (e instanceof QuacoError && !/^(RATE_LIMIT|HTTP_(429|5\d\d))$/.test(e.code)) throw e;
      return null;
    });
  }

  /** Waits for the final block. Throws `NOT_INCLUDED` once the operation can no longer be executed. */
  async wait(p: Pick<Prepared, "id" | "validUntil">): Promise<Omit<Receipt, "fee">> {
    // A block after `validUntil` proves that the operation is void. Without blocks its end stays unknown.
    const end = Date.now() + 10 * 60_000;
    while (Date.now() < end) {
      const s = await this.#patient(`send/${p.id.toUpperCase()}`);
      if (s?.status === "confirmed") return { id: p.id, height: s.block };
      if (s?.status === "failed" || s?.status === "rejected") throw new QuacoError(s.error ?? "REJECTED");
      if (s && s.time > p.validUntil) throw new QuacoError("NOT_INCLUDED");
      await pause(this.#interval);
    }
    throw new QuacoError("TIMEOUT");
  }

  /**
   * Signs, submits and waits for the final block. After `TIMEOUT` or a network error the payment may still happen:
   * to be able to check, call `prepare`, store the result, then `submit` and `wait`.
   */
  async send(sender: Wallet, op: Operation, o: Omit<BuildOptions, "sponsor"> = {}): Promise<Omit<Receipt, "fee">> {
    const p = await this.prepare(sender, op, o);
    await this.submit(p).catch((e) => {
      // Without an answer it is not known whether the gateway took the operation, so `wait` finds out.
      if (e instanceof QuacoError) throw e;
      return this.submit(p).catch((again) => {
        if (again instanceof QuacoError) throw again;
      });
    });
    return this.wait(p);
  }

  /** Gives a mandate to an agent and returns its id once the block is final. */
  async grant(owner: Wallet, op: GrantMandate): Promise<Omit<Receipt, "fee"> & { mandate: string }> {
    const { sequence } = await this.account(owner.address);
    const receipt = await this.send(owner, op, { sequence });
    return { ...receipt, mandate: mandateId(this.#chain, owner.address, sequence) };
  }
}
