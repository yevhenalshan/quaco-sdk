# QPQRC-401: limited payments of AI agents

Status: **testnet**, active on `quaco-core-test-1` since block 4178. Its public gateway accepts these operations
without a sponsor. Not audited. The deposit and the limits are proposals.

An agent has its own account and its own key. The owner signs a **mandate** once: which agent, which asset, how much, to
whom and until when. The agent then signs each payment alone, and the owner's balance pays. Every node checks the limits,
so a stolen agent key or a deceived model can spend no more than the mandate allows. The owner's key is never given away.

## Mandate

`mandate` is `H("QUACO/MANDATE/V1", chain, owner, sequence)`, where `sequence` is the number of the owner's operation.
`H` and the number encoding are those of [QPQRC-20](QPQRC-20.md).

| Field | Rule |
|---|---|
| `asset` | One token, or empty for QUACO |
| `per_payment` | The most one operation may send, all its recipients together. Without network costs |
| `per_day` | The most in 24 hours, at least `per_payment`. The 24 hours start with the first payment. For QUACO it includes fees and storage deposits |
| `costs_per_day` | Fees and storage deposits in 24 hours, in uquaco. Only for tokens, otherwise 0 |
| `total` | Optional. The most over the whole life of the mandate, counted like `per_day` |
| `expires_at` | Unix time, at most 366 days ahead. After it the agent cannot pay |
| `recipients` | Up to 16 addresses, sorted, without repeats. Empty means anyone |

A mandate cannot be edited. To change it, grant a new one and revoke the old one.

## Operations

All need format 2 of the operation.

| No. | Operation | Data | Who |
|---|---|---|---|
| 17 | grant mandate | agent, the agent's key?, terms | owner, with the main key |
| 18 | revoke mandate | mandate | owner, with the main key |
| 19 | agent pay | mandate, 1 to 1024 outputs (to, amount, reference?) | agent |

- The grant opens the agent's account if it does not exist. With the agent's key in the grant, its first payment is as
  short as the next ones, about 3.4 KB, and fits into an HTTP header. A key of an existing account is never replaced.
- The owner pays the amount, the fee and the storage deposits. The agent needs no QUACO. A sponsor other than the
  owner may pay the fee and the deposits instead, and then they do not count towards the mandate.
- The agent cannot pay the owner, change a mandate, or pass it on.
- Several mandates may exist at the same time. **Their limits add up.**
- Revoking works from the block that contains it. A payment in an earlier block stays.

## How this fits the owner's account

- Payments of agents also count towards the owner's daily limit, if the account has a recovery key. A mandate can
  therefore not go around that limit, and the main key alone is enough to grant one.
- **Any change of the owner's keys ends all mandates**: a new main key, a new recovery key, a recovery. Whoever stole the
  old key may have granted them. The owner grants them again and revokes the old ones to get the deposits back.
- An account with mandates cannot be closed.

## Fee and storage deposit

One agent payment in QUACO to one recipient costs about 0.006 QUACO, like other payments. A mandate needs a deposit of
0.05 QUACO (proposal), returned on revoking, also after the mandate has expired.

## Refusals

The network checks the mandate before the block. A payment outside the terms costs nothing. If a payment enters a block
and fails there, for example because the owner has too few tokens, only its fee is charged and counted.

| Code | Meaning |
|---|---|
| `NOT_ACTIVATED` | The rules are not active at this height |
| `BAD_MANDATE` | Terms that contradict each other, or a wrong expiry |
| `NO_MANDATE` | No such mandate, or it was revoked |
| `UNAUTHORIZED` | The mandate belongs to another agent or owner |
| `STALE_POLICY` | The owner's keys changed after the grant |
| `MANDATE_EXPIRED` | The time is over |
| `RECIPIENT_NOT_ALLOWED` | Not in the list, or the owner |
| `BUDGET_EXCEEDED` | More than `per_payment`, `per_day`, `costs_per_day` or `total` |
| `LIMIT_EXCEEDED` | The owner's own daily limit |

## What an owner must know

- The whole budget can be lost. The network knows the numbers, not whether a purchase was sensible.
- An empty recipient list lets a stolen key send the budget to the thief. List the shops where possible.
- Everything is public: the owner, the agent, the limits and every payment. Use a separate account for agents.
- Give each agent its own key and mandate. Two programs with one agent key disturb each other's sequence.
- Agent keys must be stored outside the model's reach. The model asks for a payment, a program with its own checks signs it.

## Not included on purpose

Recurring payments without a signature, mandates that agents pass on to other agents, and changing the terms of a
mandate. Holding the money until delivery and refunds need their own standard.
