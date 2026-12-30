import { type Amount, toHex, toU64 } from "./codec.ts";
import {
  type Body,
  type GrantMandate,
  type Operation,
  SIGNATURE_BYTES,
  feeOf,
  isApproved,
  mandateId,
  operationId,
} from "./operation.ts";
import { SignedOperation, type Wallet } from "./wallet.ts";

/** A refusal by the network. `code` is stable, for example `INSUFFICIENT_FUNDS`. */
export class QuacoError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "QuacoError";
    this.code = code;
  }
}

export type Deposit = { payer: string; amount: bigint };
export type Account = {
  address: string;
  exists: boolean;
  /** uquaco: 1 QUACO is 1,000,000 uquaco. */
  balance: bigint;
  sequence: bigint;
  hasKey: boolean;
  hasRecovery: boolean;
  deposit: Deposit | null;
  /** How many QPQRC records the account owns. */
  entries: number;
};
export type Asset = {
  asset: string;
  issuer: string;
  symbol: string;
  decimals: number;
  cap: bigint;
  supply: bigint;
  metadata: string | null;
  minter: string | null;
  nextMinter: { address: string; effectiveAt: number } | null;
  deposit: Deposit;
};
export type Holding = { asset: string; owner: string; amount: bigint };
/** QPQRC-401: what an agent may still spend from the account of `owner`. */
export type Mandate = {
  mandate: string;
  owner: string;
  agent: string;
  /** `null` means QUACO. */
  asset: string | null;
  perPayment: bigint;
  perDay: bigint;
  costsPerDay: bigint;
  total: bigint | null;
  expiresAt: number;
  recipients: string[];
  /** Spent in the window of 24 hours that started at `windowStart`. */
  spentToday: bigint;
  windowStart: number;
  spent: bigint;
  deposit: Deposit;
};
export type Capabilities = {
  chain: string;
  height: number;
  /** Time of the last block, Unix seconds. */
  time: number;
  minDelay: number;
  platform: {
    standards: string[];
    accountDeposit: bigint;
    holdingDeposit: bigint;
    assetDeposit: bigint;
    maxNewEntries: number;
  } | null;
  /** `null` until payments of agents (QPQRC-401) are active. */
  agents: { mandateDeposit: bigint; maxRecipients: number; maxSeconds: number } | null;
};
/** What would happen now. `error` set means: the fee is charged but nothing else happens. */
export type Quote = { fee: bigint; deposit: bigint; error: string | null };
export type Receipt = { id: string; height: number; fee: bigint };

export type BuildOptions = {
  /** Address of whoever pays the fee and the deposit instead of the sender. */
  sponsor?: string;
  /** Limits agreed to by the payer. By default exactly what the node quotes now. */
  maxFee?: Amount;
  maxDeposit?: Amount;
  /** Set it to send several operations without waiting for each. */
  sequence?: Amount;
  /** Seconds until the operation can no longer enter a block. Default 120. */
  ttl?: number;
};
export type SendOptions = Omit<BuildOptions, "sponsor"> & { sponsor?: Wallet; recovery?: Wallet };

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

const deposit = (d: any): Deposit | null => (d ? { payer: d.payer, amount: BigInt(d.amount) } : null);

const mandate = (m: any): Mandate => ({
  mandate: m.mandate,
  owner: m.owner,
  agent: m.agent,
  asset: m.asset,
  perPayment: BigInt(m.per_payment),
  perDay: BigInt(m.per_day),
  costsPerDay: BigInt(m.costs_per_day),
  total: m.total === null ? null : BigInt(m.total),
  expiresAt: m.expires_at,
  recipients: m.recipients,
  spentToday: BigInt(m.spent_today),
  windowStart: m.window_start,
  spent: BigInt(m.spent),
  deposit: deposit(m.deposit)!,
});

/**
 * What `Payer` and `paywall` need to know from the network. `Client` asks a node, `Testnet` the public gateway.
 */
export interface Network {
  chain(): Promise<string>;
  /** `time` is that of the last block, Unix seconds. */
  capabilities(): Promise<{ time: number }>;
  /** `agent` is the address that signs. The gateway can find a mandate only among the operations of an address. */
  mandate(id: string, agent: string): Promise<Pick<Mandate, "mandate" | "owner" | "asset"> | null>;
  build(sender: Wallet, op: Operation, o?: BuildOptions): Promise<{ body: Body; withKey: boolean }>;
  /** Without it a shop learns of a refusal only after sending. */
  simulate?(bytes: Uint8Array): Promise<Quote>;
  broadcastBytes(bytes: Uint8Array, body: Body): Promise<Pending>;
  wait(p: Pending): Promise<unknown>;
  find(id: string, since: number): Promise<{ error: string | null } | null>;
}

/** Talks to one node. The node's HTTP interface has no encryption or login: keep it on a private address. */
export class Client implements Network {
  readonly url: string;
  #chain: string | null = null;

  constructor(url: string) {
    this.url = url.replace(/\/+$/, "");
  }

  async #call(path: string, body?: Uint8Array): Promise<any> {
    const post = body && { method: "POST", body: body as Uint8Array<ArrayBuffer> };
    const r = await fetch(`${this.url}/${path}`, { ...post, signal: AbortSignal.timeout(10_000) });
    const json: any = await r.json();
    if (!r.ok) throw new QuacoError(json.error ?? `HTTP_${r.status}`);
    return json;
  }

  async chain(): Promise<string> {
    return (this.#chain ??= (await this.capabilities()).chain);
  }

  async height(): Promise<number> {
    return (await this.#call("status")).height;
  }

  async capabilities(): Promise<Capabilities> {
    const c = await this.#call("capabilities");
    const p = c.platform;
    return {
      chain: c.chain,
      height: c.height,
      time: c.time,
      minDelay: c.min_delay,
      platform: p && {
        standards: p.standards,
        accountDeposit: BigInt(p.account_deposit),
        holdingDeposit: BigInt(p.holding_deposit),
        assetDeposit: BigInt(p.asset_deposit),
        maxNewEntries: p.max_new_entries,
      },
      agents: c.agents && {
        mandateDeposit: BigInt(c.agents.mandate_deposit),
        maxRecipients: c.agents.max_recipients,
        maxSeconds: c.agents.max_seconds,
      },
    };
  }

  async account(address: string): Promise<Account> {
    const a = await this.#call(`account/${address}`);
    return {
      address,
      exists: a.exists,
      balance: BigInt(a.balance ?? 0),
      sequence: BigInt(a.sequence ?? 0),
      hasKey: a.has_key ?? false,
      hasRecovery: Boolean(a.recovery),
      deposit: deposit(a.deposit),
      entries: a.entries ?? 0,
    };
  }

  async #entry(id: string): Promise<any> {
    return this.#call(`entry/${id}`).catch((e) => {
      if (e instanceof QuacoError && e.code === "NOT_FOUND") return null;
      throw e;
    });
  }

  /** `null` if there is no such mandate or it was revoked. */
  async mandate(id: string): Promise<Mandate | null> {
    const m = await this.#entry(id);
    return m?.standard === "QPQRC-401" ? mandate(m) : null;
  }

  /** Mandates that this account gave or received, at most 1000. */
  async mandates(address: string): Promise<Mandate[]> {
    const { entries } = await this.#call(`entries/${address}`);
    return entries.filter((e: any) => e.standard === "QPQRC-401").map(mandate);
  }

  /** `null` if there is no such token. */
  async asset(id: string): Promise<Asset | null> {
    const a = await this.#entry(id);
    if (!a || a.symbol === undefined) return null;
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
      deposit: deposit(a.deposit)!,
    };
  }

  async holding(asset: string, owner: string): Promise<Holding> {
    const h = await this.#call(`holding/${asset}/${owner}`);
    return { asset, owner, amount: BigInt(h.amount) };
  }

  /** Token balances of one account, at most 1000. */
  async holdings(owner: string): Promise<Holding[]> {
    const { entries } = await this.#call(`entries/${owner}`);
    return entries
      .filter((e: any) => e.amount !== undefined)
      .map((e: any) => ({ asset: e.asset, owner, amount: BigInt(e.amount) }));
  }

  /** Builds an unsigned operation with the current sequence, fee and deposit. */
  async build(sender: Wallet, op: Operation, o: BuildOptions = {}): Promise<{ body: Body; withKey: boolean }> {
    const account = await this.account(sender.address);
    if (!account.exists) throw new QuacoError("NO_ACCOUNT");
    const sequence = toU64(o.sequence ?? account.sequence);
    const withKey = !account.hasKey && sequence === account.sequence;
    const body: Body = {
      sender: sender.address,
      sequence,
      maxFee: 1n << 40n,
      validUntil: Math.floor(Date.now() / 1000) + (o.ttl ?? 120),
      op,
      maxDeposit: 1n << 50n,
      sponsor: o.sponsor ?? null,
    };
    if (o.maxDeposit !== undefined) body.maxDeposit = o.maxDeposit;
    // An operation that waits for an earlier one cannot be simulated yet.
    else if (sequence !== account.sequence) throw new Error("set maxDeposit when you set sequence");
    else body.maxDeposit = (await this.quote(body, sender)).deposit;
    body.maxFee = o.maxFee ?? feeOf(body, withKey);
    return { body, withKey };
  }

  /** Runs the operation on the current state without signatures. Nothing changes. */
  async quote(body: Body, sender: Wallet): Promise<Quote> {
    const { hasKey } = await this.account(sender.address);
    const s = new SignedOperation(body, "", EMPTY, hasKey ? null : toHex(sender.publicKey));
    if (isApproved(body.op)) s.approval = EMPTY;
    if (body.sponsor) s.sponsorship = EMPTY;
    const r = await this.#call("simulate", s.encode());
    if (!r.accepted) throw new QuacoError(r.error);
    return { fee: BigInt(r.fee), deposit: BigInt(r.deposit), error: r.error };
  }

  /** Builds, signs and submits. Returns at once; `wait` tells how it ended. */
  async submit(sender: Wallet, op: Operation, o: SendOptions = {}): Promise<Pending> {
    const { sponsor, recovery, ...rest } = o;
    const { body, withKey } = await this.build(sender, op, sponsor ? { ...rest, sponsor: sponsor.address } : rest);
    const signed = sender.signOperation(body, await this.chain(), withKey);
    if (recovery) signed.approve(recovery);
    if (sponsor) signed.sponsor(sponsor);
    return this.broadcast(signed);
  }

  /** Submits and waits for the final block. Throws `QuacoError` if the action did not happen. */
  async send(sender: Wallet, op: Operation, o: SendOptions = {}): Promise<Receipt> {
    return this.wait(await this.submit(sender, op, o));
  }

  /** Gives a mandate and returns its id once the block is final. */
  async grant(owner: Wallet, op: GrantMandate, o: SendOptions = {}): Promise<Receipt & { mandate: string }> {
    const sequence = toU64(o.sequence ?? (await this.account(owner.address)).sequence);
    const receipt = await this.send(owner, op, { ...o, sequence });
    return { ...receipt, mandate: mandateId(await this.chain(), owner.address, sequence) };
  }

  /** Safe to repeat with the same signed operation: it can be executed only once. */
  async broadcast(signed: SignedOperation): Promise<Pending> {
    if (signed.chain !== (await this.chain())) throw new Error("signed for another network");
    return this.broadcastBytes(signed.encode(), signed.body);
  }

  /** The same for an operation that arrived as bytes from somebody else. */
  async broadcastBytes(bytes: Uint8Array, body: Body): Promise<Pending> {
    const [chain, from] = [await this.chain(), await this.height()];
    await this.#call("tx", bytes);
    return { id: operationId(body, chain), from, validUntil: Number(body.validUntil) };
  }

  /** What an operation from somebody else would do now. Signatures are NOT checked. */
  async simulate(bytes: Uint8Array): Promise<Quote> {
    const r = await this.#call("simulate", bytes);
    if (!r.accepted) throw new QuacoError(r.error);
    return { fee: BigInt(r.fee), deposit: BigInt(r.deposit), error: r.error };
  }

  /**
   * Looks for an operation in the final blocks from the newest back to the time `since`.
   * `null` means that no such block has it. `error` set means: the fee was charged, nothing else happened.
   */
  async find(id: string, since: number): Promise<(Receipt & { error: string | null }) | null> {
    for (let height = await this.height(); height > 0; height--) {
      const block = await this.#call(`block/${height}`);
      const t = block.txs.find((t: any) => t.hash === id);
      if (t) return { id, height, fee: BigInt(t.fee), error: t.error };
      if (Math.floor(block.time / 1000) < since) break;
    }
    return null;
  }

  async wait(p: Pending): Promise<Receipt> {
    let next = p.from + 1;
    for (;;) {
      const late = Date.now() / 1000 > p.validUntil + 5;
      for (const top = await this.height(); next <= top; next++) {
        const block = await this.#call(`block/${next}`);
        const t = block.txs.find((t: any) => t.hash === p.id);
        if (t?.error) throw new QuacoError(t.error);
        if (t) return { id: p.id, height: next, fee: BigInt(t.fee) };
      }
      if (late) throw new QuacoError("NOT_INCLUDED");
      await pause(300);
    }
  }
}

export type Pending = { id: string; from: number; validUntil: number };

const EMPTY = "00".repeat(SIGNATURE_BYTES);

