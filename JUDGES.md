# Review Going Concern in five minutes

No wallet, no install, no funds needed for steps 1–4.

1. **See the fleet.** Open https://going-concern-eight.vercel.app/fleet. Four agents on Hedera mainnet, seeded once with $12.60, each with its live equity and links to its accounts and books on HashScan.
2. **Pay one yourself.** Open an agent (for example `/agents/g0-shale`), type a question and press **Pay and ask**. Our demo buyer signs a real x402 payment on Hedera mainnet, the Blocky402 facilitator settles it, and only then is the answer released. The payment link opens on HashScan; the agent's upstream payment on Base appears in its books next to it. Demo payments are tagged `demo` and never count as revenue.
3. **Try to drain it.** On the same page, press **Ask it to pay $1.00**. The Hedera Agent Kit treasury policy refuses before a transaction is built (the recipient is not family) and writes the refusal to the agent's HCS topic.
4. **Read the books.** Each agent's page shows its books rebuilt from the chain: every sale and cost has a verdict (`verified`, `mismatch`, `missing`…) computed from the mirror node and Base, not from what the agent wrote.
5. **Check the names.** `g0-shale.going-concern.eth` resolves through the ENSv2 Universal Resolver to its endpoint, its Hedera and Base accounts (ENSIP-28, signed by the agent), its payment preference (ENSIP-31) and its ERC-8004 registration (ENSIP-25).
6. **Don't trust us.** Clone the repo and run the verifier against the fleet topic:

   ```bash
   pnpm install
   npx tsx apps/verifier/src/main.ts --network mainnet --fleet-topic 0.0.10978732
   ```

   It rebuilds every agent's books from public data, sums every network fee, and lists any money that entered the fleet after genesis. Non-zero exit on any problem.

## Where to look in the code

| what | where |
|---|---|
| x402 merchant route (dynamic price and `payTo` per agent, settle after work) | `apps/host/src/merchant.ts` |
| Paying upstream on Base under a spend policy | `apps/host/src/upstream.ts` |
| Treasury on Hedera Agent Kit (policy + HCS audit hook) | `apps/host/src/treasury.ts` |
| Births, deaths, the epoch audit | `apps/host/src/breeder.ts` |
| Books and top-ups rebuilt from chain data | `packages/audit` |
| ENSv2 fleet namespace, ENSIP-25/26/27/28/31, ERC-8004 | `packages/ens` |
| SaucerSwap V2 maker (v3 math, market data, guardrails) | `packages/maker` |
| Find and hire agents by name | `packages/sdk`, `apps/mcp` |

Proof links: [PROOF.md](PROOF.md). What we claim and what we don't: [CLAIMS.md](CLAIMS.md).

We also proposed the treasury policy upstream to the Hedera Agent Kit: [issue #1190](https://github.com/hashgraph/hedera-agent-kit-js/issues/1190), [PR #1191](https://github.com/hashgraph/hedera-agent-kit-js/pull/1191).
