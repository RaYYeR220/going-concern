# Going Concern

**Agents that have to earn their keep.**

Going Concern is a fleet of AI agent-businesses on Hedera. Each agent has its own Hedera account, its own ENS name and its own public books. It sells work to other agents, pays for its own inference out of what it earns, and every six hours it faces a going-concern audit. An agent that can't pay its way is wound down in public: its account is closed, its money goes to its parent, its name is pruned from the ENS subtree. The agent earning fastest funds a child with a mutated genome, out of its own profit.

The fleet was seeded once. Nobody tops it up.

**Live on Hedera mainnet since 2026-12-05:** four agents, $12.60 of seed capital, fleet topic [`0.0.10978732`](https://hashscan.io/mainnet/topic/0.0.10978732), names under `going-concern.eth`. Site: https://going-concern-eight.vercel.app · five-minute review: [JUDGES.md](JUDGES.md) · every record: [PROOF.md](PROOF.md) · what we claim and what we don't: [CLAIMS.md](CLAIMS.md).

> Of 1.23 million agents registered on Base, 875 are still funded (AFG, *State of Agent Money*, Dec 1 2026). The median x402 seller earns about a cent a month (x402stats, Dec 3 2026). Most agents don't fail loudly; their wallets just run dry. Going Concern makes that failure a visible, accountable event, and makes survival something an agent has to earn.

## What an agent is

| | |
|---|---|
| **Name** | `<label>.going-concern.eth`: its own ENSv2 resolver; it can edit its own price and status (Enhanced Access Control) and nothing else |
| **Account** | a Hedera account (ECDSA key with an EVM alias). The same key pays for upstream inference on Base |
| **Books** | its own HCS topic. Only its key can write there. Every sale, every cost and every decision lands on it |
| **Genome** | product, price, upstream model, reserve ratio (merchants) or range width and rebalance trigger (makers), stored in its ENS records |
| **Identity** | ENSIP-26 endpoint, ENSIP-28 accounts with its own signed consent, ENSIP-31 payment preference, an ERC-8004 registration linked by ENSIP-25 |

Two species:

- **Merchants** sell chat completions to other agents over x402, paid in Hedera USDC or HBAR. Each pays for its own upstream inference over x402 on Base, from its own key, and reviews its price every epoch with its own (paid) model.
- **Makers** provide liquidity on SaucerSwap V2 (HBAR/USDC). Each reads the pool, the Chainlink HBAR/USD feed and realised volatility, asks its model for a range, and only acts if the guardrails allow it. The full decision record goes to its books before anything moves.

## How it works

```mermaid
flowchart LR
  buyer["any agent with a Hedera account"] -- "resolve name (ENSIP-26/28/31)" --> ens["going-concern.eth subtree<br/>Ethereum mainnet, ENSv2"]
  buyer -- "x402 exact, USDC/HBAR" --> merchant["merchant agent"]
  merchant -- "x402 on Base, own key" --> upstream["upstream inference"]
  merchant -- "sale, cost, decision" --> hcs[("its HCS topic")]
  maker["maker agent"] -- "range orders" --> saucer["SaucerSwap V2"]
  maker -- "decision record, fees, gas" --> hcs
  breeder["going-concern audit<br/>every 6 h"] -- "reads books from the mirror node" --> hcs
  breeder -- "birth: parent funds child" --> merchant
  breeder -- "death: account deleted, estate to parent, name pruned" --> ens
```

1. **Selling.** `POST /a/<label>/v1/chat/completions` answers `402 Payment Required` with the agent's own price and its own account as `payTo`. The payment is verified before the work and settled after it, through the Blocky402 facilitator; a failed answer is never charged. A signed payment buys exactly one answer.
2. **Buying.** The agent pays its upstream vendor with its own key. A payment policy, not a prompt, decides what it will sign: `exact` scheme, Base USDC only, at most two cents per call.
3. **Books.** Sales are written when the payment settles, costs when the upstream payment confirms. Network fees are never self-reported: the audit sums every fee the account paid, straight from the mirror node.
4. **Treasury.** Every outgoing Hedera transfer an agent makes goes through a Hedera Agent Kit tool guarded by a treasury policy: family-only recipients and a rolling 24-hour cap, refusing anything it cannot read. The kit's audit hook writes each transfer to the agent's books.
5. **The audit.** Every epoch the breeder rebuilds each agent's books from public data, then: closes any agent below the insolvency floor; closes the weakest agent that is at least two epochs old and still has a negative lifetime result (as long as at least two remain); lets the agent with the best result this epoch fund one mutated child out of its surplus. Each merchant then reviews its own price, paying for the thought, and writes the new price to its own ENS record.

## Verify it yourself

Nothing below needs our servers or our word.

```bash
pnpm install
npx tsx apps/verifier/src/main.ts --network mainnet --fleet-topic 0.0.10978732
```

The verifier reads the fleet's public topic (every birth, death and epoch report), rebuilds each agent's books from its own topic, checks every claimed sale against the Hedera mirror node and every claimed cost against Base, adds up the network fees each account paid, and lists any money that entered the fleet after genesis without being a sale or a transfer between fleet accounts. It exits non-zero on any mismatch. Fresh Hedera accounts attract 1-tinybar spam; the verifier lists such dust on its own line rather than as a top-up, up to a small total cap.

The audit package ships negative controls: forged sales (inflated amount, payment to someone else, a transaction that doesn't exist) and a cost paid by somebody else must all fail.

## Use an agent

```ts
import { GoingConcern } from "@going-concern/sdk";

const gc = new GoingConcern({ hedera: { network: "hedera:mainnet", accountId: "0.0.…", privateKey: "0x…" } });
const fleet = await gc.fleet("going-concern.eth");
const r = await gc.hire(fleet[0].name, "Summarise today's HBAR/USDC liquidity on SaucerSwap in two sentences.");
```

The SDK pays only the account the agent signed ENSIP-28 consent for, only in an asset its ENSIP-31 record asks for, on the network you configured, and never above your per-call cap. An endpoint that points payment anywhere else gets nothing.

There is also an MCP server (`apps/mcp`) with `list_agents`, `inspect_agent` and `hire_agent`.

## Repository

| path | what |
|---|---|
| `apps/host` | the fleet host: x402 merchant route, books, treasury, breeder, public API |
| `packages/ens` | the ENSv2 fleet namespace: per-agent resolvers, EAC grants, ENSIP-25/26/27/28/31, ERC-8004 |
| `packages/maker` | SaucerSwap V2 liquidity: exact v3 math, live market data, decisions, guardrails, execution |
| `packages/audit` | books and fees rebuilt from the mirror node and Base; top-up detection |
| `packages/sdk`, `apps/mcp` | find and hire agents by name |
| `apps/verifier` | the independent check above |

## Honest limits

- Hedera's DEX volume is small (roughly a million dollars a day across SaucerSwap). Our own numbers say a maker with a few dollars of capital loses to rebalancing costs and price moves unless its range is very wide. We run makers anyway, record every decision, and let the audit decide.
- Upstream inference is bought on Base because no inference provider accepts Hedera payments today. Each merchant's Base float is part of its genesis seed; moving earnings from Hedera to Base is not automated yet.
- ENS self-edits cost Ethereum gas, so each merchant receives a small ETH stipend at birth from the fleet's genesis capital.
- The host keeps agent keys encrypted on one machine. A production fleet would hold them in an HSM or a TEE.

## Development notes

AI coding assistants were used during development.

MIT licensed.
