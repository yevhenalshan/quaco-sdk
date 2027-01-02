# Quaco SDK

Build on Quaco, a blockchain where every signature is post-quantum from the first block. This is the TypeScript SDK:
wallets, payments, QPQRC-20 token transfers and limited payments of AI agents, signed with ML-DSA-65 (FIPS 204).

> **Test network only.** Quaco and this SDK are not audited. Test coins have no monetary value, and balances may be
> reset. Formats may change. Never reuse a key from another network.

## Your first payment

You need Node.js 22.18 or newer. No node, no sign-up and no key from us.

```bash
git clone https://github.com/yevhenalshan/quaco-sdk && cd quaco-sdk
npm ci
node examples/payment.ts
```

The example makes a wallet, gets 10 test coins and pays 1 QUACO. It ends with a link to the final payment in the explorer.

In your own project, install the SDK from GitHub. It is not on npm yet.

```bash
npm install github:yevhenalshan/quaco-sdk
```

```ts
import { QUACO, Testnet, Wallet } from "@quaco/sdk";

const testnet = new Testnet();
const wallet = new Wallet(process.env.QUACO_SEED!); // 32 bytes in hex. Wallet.random().exportSeed() makes one

await testnet.requestCoins(wallet.address);
const { id, height } = await testnet.send(wallet, { type: "pay", outputs: [{ to, amount: 5n * QUACO }] });
```

`send` returns after the block is final. Amounts are whole numbers in uquaco: 1 QUACO is 1,000,000 uquaco.

## Send a token

```ts
const token = await testnet.asset(assetId); // null if there is no such token
await testnet.send(wallet, { type: "transfer_asset", asset: assetId, outputs: [{ to, amount: 100 }] });
```

To look at a real one, take the test token `QTEST`: `b53eda2c9f63b3176e0d4b7ea3a192ec9cd298c8bfda544e5f0d14420c7222f8`.

After a key change or a recovery an account keeps its address. Tell the wallet which account its key signs for:
`new Wallet(newSeed, accountAddress)`.

Identify a token by its full asset id. Anyone can create another token with the same symbol.

## Let an AI agent pay

The owner signs once how much an agent may spend, where and until when. The agent has its own key and no money. Every node
checks the limits, so a stolen agent key or a fooled model cannot spend more.

```ts
const { mandate } = await testnet.grant(owner, {
  type: "grant_mandate", agent: agent.address, agentKey: toHex(agent.publicKey),
  perPayment: QUACO / 20n, perDay: QUACO, expiresAt, recipients: [shop],
});
const payer = new Payer({ client: testnet, wallet: agent, mandate, journal: new FileJournal("journal"), maxAmount: QUACO / 50n });
const { response } = await payer.fetch("report-1", "https://shop.example/report"); // pays if the shop asks
```

`paywall` is the shop's side: it puts a price on HTTP requests. Run both with `node examples/agent.ts`.

## Never pay twice

After a lost connection or `TIMEOUT` a payment may still happen. Do not send a new one. Sign once, store the result,
then repeat the same bytes: the network executes them at most once.

```ts
const payment = await testnet.prepare(wallet, { type: "pay", outputs });
await save(payment); // id, bytes, validUntil
await testnet.submit(payment); // safe to repeat
await testnet.wait(payment);
```

## What works today

| | Public test network, `Testnet` | Your own node, `Client` |
|---|---|---|
| Balances, payments, test coins | Yes | Yes, without the faucet |
| Send a token | Yes | Yes |
| Create, mint or burn a token | Not open yet | Yes |
| Pay the fee for a user (sponsor) | Not open yet | Yes |
| Payments of AI agents ([401](docs/QPQRC-401.md), [402](docs/QPQRC-402.md)) | Yes | Yes |

The node is not public yet, so today `Client` is useful only for reading the code and preparing an integration.

Limits of the public network for one connection: 120 requests a minute, 200 payments and 3 requests for coins a day. All
users together have 2,000 payments and 100 requests for coins a day. An address gets coins once a day.

## Costs

A payment costs about 0.006 QUACO, the first one of an account about 0.008. A new record on the network needs a deposit: 0.1
QUACO for a new account, 0.05 for a mandate and 0.01 for a new token balance. The sender pays it, and it returns when the record is gone.
`prepare` counts both and the network never takes more than the signed limits.

## When something is refused

Errors are `QuacoError` with a stable `code`.

| Code | What to do |
|---|---|
| `NO_ACCOUNT` | The address has never received coins |
| `INSUFFICIENT_FUNDS` | Add coins, and count the fee and the deposit |
| `LIMIT_EXCEEDED` | The account has a recovery key, and this is above its daily limit. Send less, or approve it in the Quaco wallet |
| `BAD_SIGNATURE` | The account has another key now. See [Send a token](#send-a-token) |
| `BAD_SEQUENCE` | Another payment of this wallet came first. Call `prepare` again |
| `NO_MANDATE`, `BUDGET_EXCEEDED`, `RECIPIENT_NOT_ALLOWED` | The mandate is gone or does not allow this payment |
| `NOT_INCLUDED` | The time limit passed and nothing happened. Prepare a new payment |
| `TIMEOUT` | The outcome is unknown. Call `wait` again with the same payment |
| `RATE_LIMIT` | Wait a minute |
| `ADDRESS_LIMIT`, `IP_LIMIT`, `DAILY_LIMIT` | The day's limit is reached. Try again tomorrow |
| `OFFLINE`, `BUSY` | Try again in a minute |

## Keep the key safe

- The 32-byte seed is the secret. Keep it out of logs, web pages and repositories.
- Signatures come from [`@noble/post-quantum`](https://github.com/paulmillr/noble-post-quantum), a JavaScript implementation. Signing time
  may depend on the secret key, so do not sign on machines shared with strangers.
- Use the SDK on a server. Browsers block requests to the gateway from other websites.

## Standards

[QPQRC-20](docs/QPQRC-20.md) describes tokens, [QPQRC-401](docs/QPQRC-401.md) limited payments of AI agents and
[QPQRC-402](docs/QPQRC-402.md) paying for an HTTP request. [`docs/vectors.json`](docs/vectors.json) has test vectors from the node: an SDK in
another language is correct when it produces the same bytes, ids and messages.

```bash
npm run check && npm test && npm run build
```

Found a problem? Open an issue, but never paste a seed into it.

License: [Apache 2.0](LICENSE).
