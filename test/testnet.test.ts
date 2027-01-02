import assert from "node:assert/strict";
import { createServer } from "node:http";
import test, { after } from "node:test";
import * as sdk from "../src/index.ts";

const chain = "ab".repeat(32), asset = "cd".repeat(32), other = "ef".repeat(32);
const [sender, known, fresh] = [1, 2, 3].map((n) => new sdk.Wallet(new Uint8Array(32).fill(n))) as [sdk.Wallet, sdk.Wallet, sdk.Wallet];
let name = "test", answers: any[] = [], posts: any[] = [], lose = 0, refuse: string | null = null;
const accounts: any = {
  [sender.address]: { balance: 5e6, sequence: 7, has_key: true, tokens: [{ asset, amount: "9007199254740993" }] },
  [known.address]: { balance: 1, sequence: 1, has_key: false, tokens: [{ asset, amount: "1" }] },
};
const mandate = "12".repeat(32);
let ops: any = {};
const server = createServer(async (req, res) => {
  const say = (x: object, code = 200) => res.writeHead(code).end(JSON.stringify(x));
  const [, , kind, arg] = req.url!.split("/");
  if (req.method === "POST") {
    let text = "";
    for await (const part of req) text += part;
    posts.push(JSON.parse(text));
    if (lose-- > 0) return req.socket.destroy();
    return refuse ? say({ error: refuse }, refuse === "INTERNAL" ? 500 : 429) : say({}, 202);
  }
  if (kind === "status") return say({ chain: name, online: true, height: 1, time: 1, platform: { account_deposit: 100000, holding_deposit: 10000 } });
  if (kind === "address") return say({ account: accounts[arg!] ?? null, txs: Object.keys(ops).map((hash) => ({ hash, code: 0, type: ops[hash].type })) });
  if (kind === "tx") return say(ops[arg!]);
  if (kind === "send") {
    const a = answers.length > 1 ? answers.shift() : answers[0];
    return a === 503 ? say({ error: "HTTP_503" }, 503) : say(a);
  }
  return say({ error: "NOT_FOUND" }, 404);
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
after(() => server.close());
const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
const net = () => new sdk.Testnet({ url, name: "test", chain, interval: 1 });
const reset = (...a: any[]) => ((answers = a), (posts = []), (lose = 0), (refuse = null), (name = "test"));
const pay = (...to: string[]): sdk.Pay => ({ type: "pay", outputs: to.map((x) => ({ to: x, amount: 5 })) });
const final = { status: "confirmed", block: 9, error: null, time: 1 };

test("a payment covers the deposit only for new addresses", async () => {
  reset();
  const cost = async (...to: string[]) => {
    const { body } = sdk.decodeSigned((await net().prepare(sender, pay(...to))).bytes);
    assert.equal(body.maxDeposit, undefined);
    return BigInt(body.maxFee) - sdk.feeOf(body, false);
  };
  // The length of the limit itself makes the estimate a few units higher than the exact fee.
  const near = (got: bigint, want: bigint) => assert.ok(got >= want && got < want + 10n, `${got}`);
  near(await cost(known.address), 0n);
  near(await cost(known.address, fresh.address), 100_000n);
});

test("a token transfer has a separate limit for deposits", async () => {
  reset();
  const limit = async (id: string, to: string) =>
    sdk.decodeSigned((await net().prepare(sender, { type: "transfer_asset", asset: id, outputs: [{ to, amount: 1 }] })).bytes).body.maxDeposit?.toString();
  assert.equal(await limit(asset, known.address), "0");
  assert.equal(await limit(other, known.address), "10000");
  assert.equal(await limit(asset, fresh.address), "110000");
  assert.equal((await net().holdings(sender.address))[0]!.amount, 9007199254740993n);
});

test("what the nodes would keep without an answer is refused before signing", async () => {
  reset();
  const refusal = async (from: sdk.Wallet, op: sdk.Operation) => net().prepare(from, op).then(() => null, (e) => e.code);
  const send = (amount: number, id = asset): sdk.TransferAsset => ({ type: "transfer_asset", asset: id, outputs: [{ to: known.address, amount }] });
  const coins = (amount: number): sdk.Pay => ({ type: "pay", outputs: [{ to: known.address, amount }] });
  const now = Math.floor(Date.now() / 1000), before = { ...accounts };
  const set = (limit: any, spent = 0, start = 0, tokens: any = [{ asset, amount: "1000", window: { start: 0, base: "0", spent: "0" } }]) =>
    (accounts[sender.address] = { balance: 1_005_616, sequence: 7, has_key: true, tokens, security: { recovery: limit && { key: "", limit, window_start: start, window_base: 1_000_000, spent } } });
  // Not even the fee.
  assert.equal(await refusal(known, send(1)), "INSUFFICIENT_FUNDS");
  set(null);
  assert.equal(await refusal(sender, coins(2_000_000)), "INSUFFICIENT_FUNDS");
  assert.equal(await refusal(sender, coins(900_000)), null);
  assert.equal(await refusal(sender, send(1001)), "INSUFFICIENT_FUNDS");
  assert.equal(await refusal(sender, send(1000)), null);
  // The gateway does not list every token.
  assert.equal(await refusal(sender, send(1000, other)), null);
  set({ percent: 10 });
  assert.equal(await refusal(sender, coins(99_000)), null);
  assert.equal(await refusal(sender, coins(101_000)), "LIMIT_EXCEEDED");
  assert.equal(await refusal(sender, send(100)), null);
  assert.equal(await refusal(sender, send(101)), "LIMIT_EXCEEDED");
  // The deposit for a new account counts too, the fee does not.
  assert.equal(await refusal(sender, { type: "pay", outputs: [{ to: fresh.address, amount: 2000 }] }), "LIMIT_EXCEEDED");
  set({ percent: 10 }, 60_000, now - 100);
  assert.equal(await refusal(sender, coins(40_000)), null);
  assert.equal(await refusal(sender, coins(40_001)), "LIMIT_EXCEEDED");
  // A new day.
  set({ percent: 10 }, 60_000, now - 86_401);
  assert.equal(await refusal(sender, coins(90_000)), null);
  // A fixed limit is about QUACO. Tokens then use 10%.
  set({ amount: 500 });
  assert.equal(await refusal(sender, coins(501)), "LIMIT_EXCEEDED");
  assert.equal(await refusal(sender, send(100)), null);
  assert.equal(await refusal(sender, send(101)), "LIMIT_EXCEEDED");
  set({ percent: 100 });
  assert.equal(await refusal(sender, coins(900_000)), null);
  // An operation that waits for an earlier one is left to the nodes.
  await net().prepare(sender, coins(2_000_000), { sequence: 8 });
  Object.assign(accounts, before);
});

test("after a key change the account keeps its address", async () => {
  reset(final);
  const changed = new sdk.Wallet(new Uint8Array(32).fill(9), sender.address);
  assert.equal(changed.address, sender.address);
  assert.notDeepEqual(changed.publicKey, sender.publicKey);
  const { body, publicKey } = sdk.decodeSigned((await net().prepare(changed, pay(known.address))).bytes);
  assert.equal(body.sender, sender.address);
  assert.equal(publicKey, null);
  // The Quaco wallet does not accept a key that belongs to another address.
  assert.equal(changed.agentCode(), `quaco-agent:${sender.address}`);
  assert.match(sender.agentCode(), /\?key=/);
  assert.throws(() => new sdk.Wallet(new Uint8Array(32), "tquaco1wrong"));
});

test("send repeats the same bytes after a lost connection and waits for the block", async () => {
  reset({ status: "pending", time: 1 }, 503, { status: "sent", time: 1 }, final);
  lose = 1;
  const r = await net().send(sender, pay(known.address));
  assert.equal(r.height, 9);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0], posts[1]);
  assert.equal(posts[0].hash, r.id.toUpperCase());
});

test("refusals keep their code", async () => {
  const code = (c: string) => (e: unknown) => e instanceof sdk.QuacoError && e.code === c;
  reset(final);
  refuse = "DAILY_LIMIT";
  await assert.rejects(net().send(sender, pay(known.address)), code("DAILY_LIMIT"));
  assert.equal(posts.length, 1);
  reset({ status: "rejected", error: "INSUFFICIENT_FUNDS", time: 1 });
  await assert.rejects(net().send(sender, pay(known.address)), code("INSUFFICIENT_FUNDS"));
  reset({ status: "sent", error: null, time: 2 ** 40 });
  await assert.rejects(net().send(sender, pay(known.address)), code("NOT_INCLUDED"));
  await assert.rejects(net().send(fresh, pay(known.address)), code("NO_ACCOUNT"));
  await assert.rejects(net().prepare(sender, { type: "burn" } as any), /accepts only pay/);
  await assert.rejects(net().prepare(sender, { ...pay(known.address), approved: true }), /second signature/);
});

test("the gateway finds the owner and the asset of a mandate", async () => {
  reset();
  const detail = { mandate, asset };
  for (const [type, extra] of [["grant_mandate", {}], ["agent_pay", { owner: known.address }]] as const) {
    ops = { AA: { type: "agent_pay", sender: sender.address, op: { detail: { mandate: other } } }, BB: { type, sender: known.address, op: { detail: { ...detail, ...extra } } } };
    assert.deepEqual(await net().mandate(mandate, sender.address), { mandate, owner: known.address, asset });
  }
  const limit = async (op: sdk.Operation) => (await net().build(sender, op)).body.maxDeposit;
  const to = (x: string) => [{ to: x, amount: 1 }];
  assert.equal(await limit({ type: "agent_pay", mandate, outputs: to(known.address) }), 0n);
  assert.equal(await limit({ type: "agent_pay", mandate, outputs: to(fresh.address) }), 110_000n);
  assert.equal(await limit({ type: "revoke_mandate", mandate }), 0n);
  const grant = { type: "grant_mandate", perPayment: 1, perDay: 1, expiresAt: 1 } as const;
  assert.equal(await limit({ ...grant, agent: known.address }), 50_000n);
  assert.equal(await limit({ ...grant, agent: fresh.address }), 150_000n);
  ops = {};
  assert.equal(await net().mandate(mandate, sender.address), null);
  await assert.rejects(limit({ type: "agent_pay", mandate, outputs: to(known.address) }), /NO_MANDATE/);
});

test("an agent pays a shop, and an unknown outcome is never a refusal", async () => {
  reset(final);
  let sold = 0;
  const answer = sdk.paywall({
    client: net(), payTo: known.address, orders: new sdk.MemoryOrders(),
    price: () => ({ amount: 5 }), handler: () => (sold++, new Response("goods")),
  });
  const payer = () => new sdk.Payer({
    client: net(), wallet: sender, journal: new sdk.MemoryJournal(), maxAmount: 5,
    fetch: (input, init) => answer(new Request(input, init)),
  });
  const { response, settlement } = await payer().fetch("one", "https://shop.example/x");
  assert.equal(await response.text(), "goods");
  assert.equal(posts[0].hash, settlement!.transaction.toUpperCase());
  assert.equal(sold, 1);

  // The gateway fails after it may have taken the payment. The next try with the same bytes succeeds.
  refuse = "INTERNAL";
  setTimeout(() => (refuse = null), 100);
  posts = [];
  await payer().fetch("two", "https://shop.example/x");
  assert.ok(posts.length >= 2 && posts.every((p) => p.hash === posts[0].hash));
  assert.equal(sold, 2);

  reset({ status: "rejected", error: "BUDGET_EXCEEDED", time: 1 });
  await assert.rejects(payer().fetch("three", "https://shop.example/x"), (e: any) => e.code === "BUDGET_EXCEEDED");
  assert.equal(sold, 2);
});

test("nothing is signed for or sent to another network", async () => {
  reset(final);
  const p = await net().prepare(sender, pay(known.address));
  name = "other";
  await assert.rejects(net().prepare(sender, pay(known.address)), /OTHER_CHAIN/);
  await assert.rejects(net().submit(p), /OTHER_CHAIN/);
  assert.equal(posts.length, 0);
});
