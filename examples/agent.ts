/**
 * An AI agent buys an answer from a paid API on the public test network. No node. Test coins have no value.
 *   node examples/agent.ts
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { Payer, QUACO, Testnet, Wallet, paywall, toHex } from "../src/index.ts";
import { FileJournal, FileOrders } from "../src/node.ts";

const testnet = new Testnet();
const file = process.env.QUACO_KEY_FILE ?? "test-wallet.key";
if (!existsSync(file)) writeFileSync(file, Wallet.random().exportSeed(), { mode: 0o600, flag: "wx" });
const owner = new Wallet(readFileSync(file, "utf8"));
if ((await testnet.account(owner.address)).balance < QUACO) await testnet.requestCoins(owner.address);

// The shop. It has only an address, no key: it cannot spend anything.
const shop = Wallet.random().address;
const answer = paywall({
  client: testnet,
  payTo: shop,
  price: () => ({ amount: QUACO / 100n, description: "One weather report" }),
  handler: () => Response.json({ city: "Kyiv", sky: "clear" }),
  orders: new FileOrders("agent-data/orders"),
});
const server = createServer(async (req, res) => {
  const r = await answer(new Request(`http://${req.headers.host}${req.url}`, { headers: req.headers as HeadersInit }));
  res.writeHead(r.status, Object.fromEntries(r.headers)).end(Buffer.from(await r.arrayBuffer()));
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/weather`;

// The owner signs once: this agent, only this shop, at most 0.05 QUACO a payment and 1 QUACO a day, for a day.
const agent = Wallet.random();
const { mandate, height } = await testnet.grant(owner, {
  type: "grant_mandate",
  agent: agent.address,
  agentKey: toHex(agent.publicKey),
  perPayment: QUACO / 20n,
  perDay: QUACO,
  expiresAt: Math.floor(Date.now() / 1000) + 86_400,
  recipients: [shop],
});
console.log(`mandate ${mandate} in block ${height}`);

// The agent has its own key and no money. The network enforces the limits, maxAmount is a second fence.
const payer = new Payer({
  client: testnet,
  wallet: agent,
  mandate,
  journal: new FileJournal("agent-data/journal"),
  maxAmount: QUACO / 50n,
});
const { response, settlement } = await payer.fetch(`weather-${height}`, url);
console.log(await response.json(), `paid: ${testnet.url}/#/tx/${settlement!.transaction.toUpperCase()}`);

await testnet.send(owner, { type: "revoke_mandate", mandate });
await payer.fetch(`again-${height}`, url).then(
  () => process.exit(1),
  (e) => console.log("after revoking:", e.code),
);
server.close();
