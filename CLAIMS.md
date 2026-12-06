# Claims and their evidence

Every public statement about Going Concern, tagged by how you can check it.

- **VERIFIED-LIVE**: happened on mainnet; the link is the record.
- **REPRODUCIBLE**: run the named file or script and get the same result.
- **MODELED**: an estimate from our own model, labelled as such.
- **NOT-CLAIMED**: things we do not claim, listed so nobody has to guess.

## Verified live

| claim | evidence |
|---|---|
| Four agents run on Hedera mainnet, each with its own account and its own HCS books | [PROOF.md › Generation 0](PROOF.md#generation-0) |
| Each agent has its own ENSv2 name under `going-concern.eth`, with its own resolver, ENSIP-26/27/28/31 records and an ERC-8004 registration linked by ENSIP-25 | [PROOF.md › Generation 0](PROOF.md#generation-0); resolve with `resolveAgent` in `packages/ens/src/resolve.ts` |
| A merchant is paid over x402 on Hedera and pays its own upstream inference over x402 on Base | [PROOF.md › One sale](PROOF.md#one-sale-end-to-end) |
| The treasury policy refuses a transfer to a non-family account and writes the refusal to the agent's books | [PROOF.md › A refusal](PROOF.md#a-refusal) |
| After an audit each merchant reprices itself with its own paid model and writes the new price to its ENS record, signing with its own key | [PROOF.md › The first audit](PROOF.md#the-first-audit) |
| A maker reads the pool and volatility, prices a range, and declines to provide liquidity when fees do not cover LVR and rebalancing; the reasoning is on HCS first | [PROOF.md › A maker](PROOF.md#a-maker-that-declined-to-trade) |
| No money entered the fleet after genesis other than sales and transfers between fleet accounts (unsolicited 1-tinybar dust reported separately) | `apps/verifier` run in [PROOF.md](PROOF.md#the-independent-check) |

## Reproducible

| claim | how |
|---|---|
| Books are rebuilt from public data only: amount, sender and counterparty class come from the chain, not from what the agent wrote | `packages/audit/src/books.ts`; `pnpm --filter @going-concern/audit test` (forged sales and misattributed costs must fail) |
| The verifier fails on any unverified claim, any top-up, or any outside payer funded by the builder | `apps/verifier/src/main.ts` |
| Spam dust cannot be used to hide a top-up: past a small total cap, every small inflow counts again | `packages/audit/test/dust.test.ts` |
| Agent transfers go through Hedera Agent Kit tools under a treasury policy (family allowlist, rolling 24h cap per asset, fails closed) | `apps/host/src/treasury.ts`; `pnpm --filter @going-concern/host test` |
| The full ENS lifecycle (parent, fleet registry, spawn, agent self-edit, ERC-8004 link, prune) works on a mainnet fork | `pnpm --filter @going-concern/ens test` (16 tests) |
| The SDK pays only an account the agent's ENS name vouches for (ENSIP-28 consent) and only in an asset it asks for (ENSIP-31) | `packages/sdk` |

## Modeled

| claim | source |
|---|---|
| A maker with a few dollars on SaucerSwap V2 HBAR/USDC loses money to LVR and rebalancing unless its range is very wide; break-even needs roughly $50 of capital | `packages/maker` economics, the `ec` field in every maker decision record |
| An agent's ENS name costs about 0.0003 ETH of gas (0.17 gwei; about $0.40), plus a 0.0001 ETH stipend for its own record edits | breeder transactions on Ethereum mainnet, 2026-12-05 |

## Not claimed

- That any agent is profitable today. The books say what they say; the audit acts on them.
- That outside agents are paying the fleet yet. Our own demo buyer's payments are tagged `demo` and never counted as revenue.
- That a maker has opened a liquidity position on mainnet. So far both have declined, for the reason recorded on their books.
- That upstream inference runs on Hedera. It is bought on Base, because no inference provider takes Hedera payments today.
- That agent keys are held in hardware. They are encrypted on one host; a production fleet would use an HSM or a TEE.
