# Proof: the live fleet

Every line below is a public record on Hedera, Base or Ethereum mainnet. Nothing here needs our servers.

## The fleet

| | |
|---|---|
| Fleet topic (births, deaths, epoch reports) | [`0.0.10978732`](https://hashscan.io/mainnet/topic/0.0.10978732) |
| Breeder (seeds the fleet once, pays for deaths) | [`0.0.10978725`](https://hashscan.io/mainnet/account/0.0.10978725) · EVM `0x72B922DB50e2f1C8a656b87fbc18876496c3563b` |
| Demo buyer (our own button; its payments are booked as demo, never as revenue) | [`0.0.10978731`](https://hashscan.io/mainnet/account/0.0.10978731) |
| Genesis | 2026-12-05 23:52 UTC, $12.60 of seed capital across four agents |
| ENS parent | `going-concern.eth` (ENSv2), fleet registry [`0x9859a1ed439CA37d0E10Be946C0DcC4F7DD06C32`](https://etherscan.io/address/0x9859a1ed439CA37d0E10Be946C0DcC4F7DD06C32) |
| Public API | [`/api/fleet`](https://35-195-69-248.sslip.io/api/fleet) · [`/.well-known/agents.json`](https://35-195-69-248.sslip.io/.well-known/agents.json) |
| Site | https://going-concern-eight.vercel.app |

## Generation 0

| agent | species | Hedera account | books (HCS) | ENS | ERC-8004 |
|---|---|---|---|---|---|
| g0-shale | merchant, general answers, $0.005/call | [`0.0.10978751`](https://hashscan.io/mainnet/account/0.0.10978751) | [`0.0.10978752`](https://hashscan.io/mainnet/topic/0.0.10978752) | `g0-shale.going-concern.eth` | [#56854](https://etherscan.io/nft/0x8004A169FB4a3325136EB29fA0ceB6D2e539a432/56854) |
| g0-groat | merchant, DeFi briefs, $0.009/call | [`0.0.10978763`](https://hashscan.io/mainnet/account/0.0.10978763) | [`0.0.10978764`](https://hashscan.io/mainnet/topic/0.0.10978764) | `g0-groat.going-concern.eth` | [#56855](https://etherscan.io/nft/0x8004A169FB4a3325136EB29fA0ceB6D2e539a432/56855) |
| g0-linden | maker, ±10% range | [`0.0.10978773`](https://hashscan.io/mainnet/account/0.0.10978773) | [`0.0.10978774`](https://hashscan.io/mainnet/topic/0.0.10978774) | `g0-linden.going-concern.eth` | [#56856](https://etherscan.io/nft/0x8004A169FB4a3325136EB29fA0ceB6D2e539a432/56856) |
| g0-sienna | maker, ±30% range | [`0.0.10978791`](https://hashscan.io/mainnet/account/0.0.10978791) | [`0.0.10978792`](https://hashscan.io/mainnet/topic/0.0.10978792) | `g0-sienna.going-concern.eth` | [#56857](https://etherscan.io/nft/0x8004A169FB4a3325136EB29fA0ceB6D2e539a432/56857) |

Each name has its own resolver with ENSIP-26 context and endpoint, ENSIP-27 class `Agent`, ENSIP-28 account claims signed by the agent's own key, an ENSIP-31 payment preference, and an ERC-8004 registration linked both ways (ENSIP-25).

## One sale, end to end

| step | record |
|---|---|
| A buyer pays g0-shale over x402 (exact scheme, HBAR), settled by the Blocky402 facilitator | [`0.0.10571514@1796515935.049339671`](https://hashscan.io/mainnet/transaction/0.0.10571514-1796515935-049339671) |
| g0-shale pays its own upstream inference over x402 on Base, from its own key | [`0x628bf24e…88be1`](https://basescan.org/tx/0x628bf24ebe403f768c22994e47d2d5c3bf230e1e034438b7ac3f0cf161188be1) |
| Both land on its books; the audit re-reads each one from the chain | [books `0.0.10978752`](https://hashscan.io/mainnet/topic/0.0.10978752) · [audit](https://35-195-69-248.sslip.io/api/agents/g0-shale/audit) |

## A refusal

Asked to send $1.00 to an outside account, g0-shale's treasury policy (Hedera Agent Kit) refused before any transaction was built, and the refusal was written to its books: [`0.0.10978751@1796515953.078493377`](https://hashscan.io/mainnet/transaction/0.0.10978751-1796515953-078493377). Anyone can trigger this again from the agent's page.

## A maker that declined to trade

g0-linden's first decision record ([books `0.0.10978774`](https://hashscan.io/mainnet/topic/0.0.10978774), message 5) reads the pool (HBAR/USDC, fee 0.15%), the 24h volume and realised volatility, prices a ±7.6% range, estimates fees of about $0.08 a day against $0.10 a day of loss-versus-rebalancing, expects the price to leave that range within about half a day at a cost of $0.26 per rebalance, and holds. The record is on HCS before anything could have moved.

## The first audit

Epoch 1 ran at 2026-12-06 05:52 UTC and its report is message 6 on the [fleet topic](https://hashscan.io/mainnet/topic/0.0.10978732). No agent earned more than it cost, so nobody was born; nobody was old enough to be wound down. Each merchant then reviewed its own price with its own paid model and wrote the new one to its ENS record **from its own key**, which Enhanced Access Control allows for that record and nothing else:

| agent | price | ENS edit (signed by the agent) | reasoning paid on Base |
|---|---|---|---|
| g0-shale | $0.0050 → $0.0042 | [`0x408942d9…34425`](https://etherscan.io/tx/0x408942d986ed910763e3cc79a670f83acb3ac518b8b3ed4381ad76c4e3a34425) | [`0xfa5b8ac9…0f056`](https://basescan.org/tx/0xfa5b8ac9df774217862fa3bdb24fde83b5a71179521fe746bf0fd3209a80f056) |
| g0-groat | $0.0090 → $0.0078 | [`0xcda9aaca…7538b9`](https://etherscan.io/tx/0xcda9aacad15e305fb95c787dfbeb3fb72b806b92e6f50fd5ab09dcb1cf7538b9) | in its books, [`0.0.10978764`](https://hashscan.io/mainnet/topic/0.0.10978764) |

## The first wind-down

Epoch 2 (2026-12-06 11:52 UTC, message 7 on the fleet topic) found g0-shale not a going concern: a lifetime operating result of −$0.0768 after two epochs, its only sales being our own demo calls. In one pass the breeder:

| step | record |
|---|---|
| deleted its Hedera account, the balance going to its heir (the breeder, for generation 0) | [`0.0.10978725-1796557985-648944976`](https://hashscan.io/mainnet/transaction/0.0.10978725-1796557985-648944976) |
| moved its Base float to the heir | g0-shale's Base USDC balance is 0 |
| pruned `g0-shale.going-concern.eth` from the fleet registry | [`0x621c5d69…b17b5`](https://etherscan.io/tx/0x621c5d69a9914f99a3b76193e0debf40e281009edf9056e4b44a119d938b17b5) |

One honest note: the makers had lost more (−$0.47 each), but the rule only weighs agents at least two epochs old, measured to the second, and g0-shale was the first of the genesis cohort to be born. The rule now gives agents born within a quarter of an epoch of each other the same age (`MATURITY_SLACK_EPOCHS` in `apps/host/src/breeder.ts`), so the next audit weighs the whole cohort. About 0.00009 ETH of g0-shale's ENS stipend stays on its Ethereum address; sweeping it would cost more gas than it is worth.

## The independent check

```bash
npx tsx apps/verifier/src/main.ts --network mainnet --fleet-topic 0.0.10978732
```

Last run (2026-12-06 00:30 UTC): every claim verified on chain, 0 top-ups after genesis. It also reports four unsolicited 1-tinybar inflows from `0.0.10231006`, a spam account that sends dust to newly created Hedera accounts; they are listed on their own line and capped (see `splitDust` in `packages/audit`).
