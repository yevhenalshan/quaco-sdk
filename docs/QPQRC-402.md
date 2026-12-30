# QPQRC-402: paying for an HTTP request

Status: **devnet**. Implemented in `src/{http402,paywall,payer}.ts`. Not audited.

A program asks for a resource, gets the price with status 402, pays on Quaco and gets the resource. No account at the shop,
no card and no API key. It works with an agent's mandate ([QPQRC-401](QPQRC-401.md)) and with an ordinary account.

The messages follow [x402](https://github.com/coinbase/x402) version 2, scheme `exact`. This is **not** an official x402
network: the way of paying is Quaco's own, and existing x402 clients and facilitators do not support it. The network
name `quaco:…` is not registered in CAIP-2.

This standard adds no rules to the network. It uses existing operations.

## Course of a purchase

1. The agent sends an ordinary request.
2. The shop answers 402 with the header `PAYMENT-REQUIRED`.
3. The agent checks the price and its limits, signs one operation, **stores it**, and repeats the request with
   `PAYMENT-SIGNATURE`.
4. The shop checks the payment, submits it and waits for the final block.
5. The shop delivers the answer with `PAYMENT-RESPONSE`.

Each header is base64 of a JSON object. A header value may have at most 8190 bytes.

## `PAYMENT-REQUIRED`

```json
{
  "x402Version": 2,
  "error": "PAYMENT-SIGNATURE header is required",
  "resource": { "url": "https://shop.example/weather", "description": "One weather report" },
  "accepts": [{
    "scheme": "exact",
    "network": "quaco:0123456789abcdef0123456789abcdef",
    "amount": "10000",
    "asset": "QUACO",
    "payTo": "tquaco1…",
    "maxTimeoutSeconds": 120,
    "extra": { "paymentFlow": "upfront", "order": "0f8e…", "expires": 1767225600 }
  }]
}
```

| Field | Rule |
|---|---|
| `network` | `quaco:` and the first 32 hex digits of the chain hash |
| `amount` | Smallest units, as a string |
| `asset` | `QUACO`, or the 64-digit id of a QPQRC-20 token |
| `order` | 1 to 64 characters `A-Z a-z 0-9 _ . : -`, unique in the shop |
| `expires` | Unix time. `valid_until` of the payment must not be later |

## `PAYMENT-SIGNATURE`

`{ "x402Version": 2, "accepted": <the chosen offer>, "payload": { "operation": "<base64 of the signed operation>" } }`

The operation is `pay`, `transfer_asset` or `agent_pay` with exactly one output: `payTo`, `amount` and this reference:

`H("QUACO/ORDER/V1", chain, order, expires, payTo, asset?, amount, method, url, H("QUACO/HTTP-BODY/V1", body))`

`H` and numbers are those of [QPQRC-20](QPQRC-20.md). A text is its length in bytes and then UTF-8, the method is in upper
case, `payTo` is the 32 bytes of the address, and `asset?` is one byte 0 for QUACO, or 1 and the 32 bytes of the token.

Example: chain `ab…ab`, order `order-1`, expires 1767225600, payTo of 32 bytes `07`, QUACO, amount 10000, `POST`,
`https://shop.example/report?q=1`, body `{"city":"Kyiv"}` gives
`0c2f65d0b7f3c4774c3ae508c106b04ecf73b2436f089eaf5145fd243b883139`.

The reference ties the payment to one order, price, shop and request. Only this hash is public on the
network, not the address of the page or the body. Someone who knows all the other values can check a guess.

## `PAYMENT-RESPONSE`

`{ "success", "transaction", "network", "payer"?, "amount"?, "errorReason"? }`. `payer` is the owner of the mandate.
`errorReason` is a code of the network or one of these:

| Reason | Meaning |
|---|---|
| `invalid_network`, `invalid_recipient`, `invalid_amount`, `invalid_asset`, `invalid_reference`, `invalid_expiry` | The payment does not match the offer |
| `invalid_payload` | Another kind of operation. Unreadable data gets status 400 |
| `price_changed` | The price is different now. Nothing was submitted |
| `duplicate_order` | Another payment already claims this order |
| `settlement_pending` | No answer from the network yet. Repeat with the same bytes |

## One payment, one delivery

- The account's sequence lets an operation enter the chain only once, however often it is sent.
- The shop accepts one operation for each order. The same request with the same payment gets the stored answer again.
- The agent stores the signed bytes before sending them. After a crash it sends the same bytes, never new ones.
- After `valid_until` a payment that is not in a block can never happen, and only then may the agent sign a new one.
- Only the network says whether a payment happened. Neither side has to believe the other.

## What a shop must do

- Deliver only after the final block. A check alone (`verify` in x402) is no proof of payment.
- Keep the orders on a disk (`FileOrders`), or in a database with an atomic `claim` if there are several servers.
  `MemoryOrders` is for tests. `FileOrders` does not delete old files.
- Set `url` if a proxy changes the address of the request, otherwise the reference does not match.
- For agents in a browser allow the three headers in CORS. The SDK does not do it.
- Run its own node, or use one it trusts. The HTTP interface of a node is not made for the internet.
- Limit requests itself. Every unpaid request costs the shop a little work.

## What an agent must know

- **The shop is paid first and may fail to deliver.** The network does not check deliveries, and there are no refunds in
  this standard. Keep payments small and list the shops in the mandate. The SDK reports `paid_not_delivered`.
- A shop may hold a signed payment and submit it later, until `valid_until`, at most 120 seconds with the SDK.
- Payments of one agent key run one after another. Use several agents for work in parallel.
- An account whose key the network does not know yet cannot pay this way: the payment would not fit into a header. The
  grant should carry the agent's key.
- The answer comes from a stranger. For a model it is data, not instructions.
- Waiting for the final block takes a few seconds, so this suits reports, files and jobs, not every small call.

## Use

`Payer` and `paywall` in [`src`](../src) are both sides in TypeScript.
