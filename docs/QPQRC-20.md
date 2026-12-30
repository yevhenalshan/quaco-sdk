# QPQRC-20: fungible tokens

Status: **testnet**, active on `quaco-core-test-1` since block 3643. Its public gateway accepts token transfers, the other
operations of this standard need a node. Not audited. Deposits and fees are proposals.

A QPQRC-20 token is a record in the state of Quaco, not a contract. All tokens follow the same rules, so nobody can hide
a special rule in one of them.

## Token

| Field | Rule |
|---|---|
| `asset` | 32 bytes: `H("QUACO/ASSET/V1", chain, issuer, sequence)`. The only identifier |
| `symbol` | 2 to 12 ASCII letters or digits, first a letter, not `QUACO` in any case. **Not unique** |
| `decimals` | 0 to 9, for display only |
| `cap` | The most units that can exist at the same time, up to 2^64 − 1 |
| `metadata` | Optional SHA3-256 of a description file. The network does not store or check the file |
| `supply` | Units that exist now |
| `minter` | Who may mint. Empty means that nobody ever can again |

`symbol`, `decimals`, `cap` and `metadata` never change. Units are whole numbers.

`H(tag, parts)` is SHA3-256 of `length(tag) ‖ tag ‖ parts`. Numbers use unsigned LEB128 with no needless bytes.

## Operations

All need format 2. `approved` means that the account's recovery key signs too.

| No. | Operation | Data | Who |
|---|---|---|---|
| 32 | create | symbol, decimals, cap, metadata?, initial, minter? | anyone |
| 33 | transfer | approved, asset, 1 to 1024 outputs (to, amount, reference?) | holder |
| 34 | mint | approved, asset, to, amount | minter |
| 35 | burn | approved, asset, amount | holder, own units only |
| 36 | set minter | approved, asset, new minter? | minter |
| 37 | accept minter | asset | the offered account |
| 38 | close | asset | issuer, when supply is 0 |

- A transfer is all or nothing. The sender cannot be one of the recipients.
- Without a minter, `initial` must be above zero.
- Burning lowers `supply`, so a minter may mint again up to `cap`. A supply that can never grow has no minter.
- The minting right moves in two steps: the new account accepts it after the network delay (7 days, 60 seconds on the
  development network) or the minter's own longer one. Until then the old minter keeps it. Offering it to yourself
  cancels the offer. Giving it up works at once and forever.

## Recovery key and daily limit

If an account has a recovery key, it can move or burn at most its daily percentage of each token (10% by default,
counted per token). If its QUACO limit is a fixed amount, tokens use 10%. An approved operation has no limit. `mint` and
`set minter` always need the approval of such an account.

## Fee and storage deposit

The fee is always in QUACO: 1000 + 1 per byte + 500 per signature + 250 per write, in uquaco (1 QUACO = 1,000,000).
One token transfer costs about 0.006 QUACO. A list costs about 0.0006 QUACO per recipient.

Each new record needs a deposit: 100 QUACO for a token, 0.01 for a balance and 0.1 for a new account. Whoever paid gets it
back when the record is gone: a balance disappears when it reaches zero. `max_deposit` limits what the payer agrees to.

A **sponsor** can pay the fee and the deposits, so users need no QUACO. The sponsor signs the same body with the tag
`QUACO/SPONSOR/V1`. The approval is good for exactly this operation, once. The sponsor must have signed something before,
so that the network knows its key. If the account has a daily limit, sponsoring counts towards it.

## Refusals

A refusal before the block costs nothing. After an operation enters a block, the fee is charged even if the action fails.

| Code | Meaning |
|---|---|
| `NOT_ACTIVATED` | The rules are not active at this height |
| `MAX_FEE_EXCEEDED`, `INSUFFICIENT_STORAGE_DEPOSIT` | The agreed limits are too low |
| `BAD_SPONSOR`, `BAD_SPONSOR_SIGNATURE` | The sponsor is the sender, unknown or did not agree |
| `STATE_LIMIT` | The block already created the most records. The operation waits for the next one |
| `BAD_ASSET` | Bad properties of a new token |
| `NO_ASSET` | No such token |
| `INSUFFICIENT_FUNDS` | Not enough units, or not enough QUACO for the deposit |
| `CAP_EXCEEDED` | Minting would exceed `cap` |
| `UNAUTHORIZED`, `APPROVAL_REQUIRED`, `TOO_EARLY` | No right, no recovery signature, or the delay has not passed |
| `LIMIT_EXCEEDED` | The daily limit of this token |
| `ASSET_IN_USE` | Units still exist |

## What wallets and shops must do

- Show and compare the full `asset`. Anyone can create another token with the same symbol.
- Treat the issuer's promises as promises. The network guarantees only the numbers, not value, reserves or redemption.
- Show whether a minter exists and how much it can still mint: `cap − supply`.
- Anyone can send any token to any account. Such a token means nothing by itself, but it must be burned or sent on
  before the account can be closed.
- A sponsor must check every field and set its own limits. It pays the fee even if the action fails.
- References and transfers are public.

## Not included on purpose

Freezing, seizing, pausing, transfer hooks, fees on transfer, allowances and a changeable symbol. They need a separate
standard and must be visible to the holder.
