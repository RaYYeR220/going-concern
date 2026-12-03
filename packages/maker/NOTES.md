# @going-concern/maker: notes

The maker species provides concentrated liquidity on SaucerSwap V2 (a Uniswap v3 fork on Hedera)
in the HBAR/USDC pool, picks its range from live volatility, earns swap fees from outside traders and books
every flow to its HCS ledger. All facts below were checked against live contracts, the mirror node and the
SaucerSwap docs/API on 2026-12-03.

## Public API

| Area | Entry points |
|---|---|
| Config | `MAINNET`, `TESTNET`, `EXTRA_POOLS`, `networkConfig()` |
| Reads | `readPool()`, `readTwapTick()`, `readPosition()` (uncollected fees from fee-growth math), `staticCollect()`, `listPositionSerials()`, `readMintFeeTinycents()`, `readAccountState()` |
| Quotes | `quote()`: exact local replay of `UniswapV3Pool.swap` over live tick data; `source: "quoter"` uses QuoterV2 where it is reachable |
| Market | `readMarket()` (realised vol + 24h volume), `fetchPoolCandles()`, `fetchSwapPrices()` (mirror-node Swap events), `readChainlinkHbarUsd()` |
| Plans (write paths) | `planSetup()`, `openPosition()` / `buildOpen()`, `collectFees()` / `buildCollect()`, `closePosition()` / `buildClose()`, `buildSwap()`, `planRebalance()`, `sizeDeposit()` |
| Execution | `DryRunExecutor` (free simulation), `EvmExecutor` (viem + JSON-RPC relay), `HieroExecutor` (`@hiero-ledger/sdk`), `settle()`, `decodeStepResult()` |
| Decisions | `decide(state, genome, { llmAdvice, guardrails })`, `widthBounds()`, `proposeWidthBps()`, `toHcsMessage()` |
| Books | `entriesForOutcome()` -> `BookEntry[]`, `markToMarket()` |
| Economics | `estimateEconomics()`, `opCostUsd()`, `GAS_USED`, `GAS_LIMIT` |
| Facade | `Maker.create({ network, agent, account, executor })` with `readState`, `decide`, `planFor`, `openPosition`, `collectFees`, `closePosition`, `rebalance` |

Math (`src/math/core.ts`) is an exact bigint port of v3-core `TickMath`, `SqrtPriceMath`, `SwapMath`,
`LiquidityAmounts` and fee-growth accounting. It is checked against `@uniswap/v3-sdk` (thousands of random
cases), against QuoterV2 on testnet (equal to the unit), against a simulated router swap on mainnet (equal to
the unit) and against simulated `collect` calls on live positions (equal to the unit).

## Contract ids

| | Mainnet (chainId 295) | Testnet (chainId 296) |
|---|---|---|
| V2 Factory | `0.0.3946833` | `0.0.1197038` |
| V2 SwapRouter | `0.0.3949434` | `0.0.1414040` |
| V2 QuoterV2 | `0.0.3949424` (unreachable on public endpoints, see gotchas) | `0.0.1390002` |
| NonfungiblePositionManager | `0.0.4053945` (the "V2" manager; `0.0.3949448` is deprecated) | `0.0.1308184` |
| LP NFT token (HTS, `SSV2-LP`) | `0.0.4054027` | `0.0.1310436` |
| TickLens | `0.0.3948950` | not documented |
| WHBAR contract / token | `0.0.1456985` / `0.0.1456986` | `0.0.15057` / `0.0.15058` |
| WhbarHelper | `0.0.5808826` | `0.0.5286055` |
| Chainlink HBAR/USD | `0xAF685FB45C12b92b5054ccb9313e135525F9b5d5` | `0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a` |
| JSON-RPC relay | `https://mainnet.hashio.io/api` | `https://testnet.hashio.io/api` |
| Mirror node | `https://mainnet.mirrornode.hedera.com` | `https://testnet.mirrornode.hedera.com` |
| SaucerSwap REST | `https://api.saucerswap.finance` | `https://test-api.saucerswap.finance` |

Tokens, the factory, router, quoter and manager use long-zero EVM addresses (`0x000…<num>`). Pools are
CREATE2 contracts and do not: resolve them from the mirror node (`/api/v1/contracts/{id}` -> `evm_address`).

### Pools

| Use | Pool | Contract | Tokens (token0 / token1) | Fee / spacing |
|---|---|---|---|---|
| Mainnet maker | id 9 | `0.0.3964804` = `0xc5b707348da504e9be1bd4e21525459830e7b11d` | USDC `0.0.456858` (6) / WHBAR `0.0.1456986` (8) | 0.15% / 30 |
| Testnet end-to-end | id 91 | `0.0.9283328` = `0x914b98992d7ed602d1f5d9084ece8160fc0e741a` | USDC `0.0.5449` (6, SaucerSwap's testnet USDC) / WHBAR `0.0.15058` (8) | 0.30% / 60 |
| Testnet, other orientation | id 1 | `0.0.2661057` = `0x37814edc1ae88cf27c0c346648721fb04e7e0ae7` | WHBAR `0.0.15058` / SAUCE `0.0.1183558` | 0.30% / 60 |

Pool 9 on 2026-12-03: tick ~76,300 (about 20.6 HBAR per USDC), active liquidity 5.14e13, observation
cardinality 1,200 (30-minute TWAP available), `feeProtocol` 68, so LPs keep **75%** of the 0.15% fee.
24h volume from the candle API: about $1.1–1.2M, with daily values ranging from $0.33M to $2.0M over 30 days.

Pool 91 is the closest testnet analogue: an HBAR/USDC-shaped pool with liquidity (about 29k USDC + 7.8k HBAR)
and occasional swaps. Its price is not arbitraged (testnet "USDC" trades around 0.42 HBAR), so the Chainlink
deviation guard is off on testnet. The TWAP guard stays on. Circle's testnet USDC `0.0.429274` has no V2 pool.

## Account requirements

Agents use an ECDSA secp256k1 key **with an EVM alias**. EVM-path transactions are signed by the address
derived from the key, so an account created without the alias would receive them on a different
(lazily created) account. `planSetup()` warns about this. Accounts with complex keys are also refused by the
mirror-node simulator ("not authorized").

One-time setup (`planSetup()` plans only what is missing):

| Step | Why | Cost (HAPI) |
|---|---|---|
| Associate the non-HBAR token (USDC `0.0.456858` / testnet `0.0.5449`) | receive collected fees and principal | $0.05 |
| Associate the LP NFT (`0.0.4054027` / `0.0.1310436`) | the manager transfers the position NFT to the recipient | $0.05 |
| Allowance: token -> position manager | `mint`/`increaseLiquidity` pull the token with `transferFrom` | $0.05 |
| Allowance: token -> swap router | rebalancing swaps that sell the token | $0.05 |
| NFT allowance for all serials -> position manager | only for `burn`, which pulls the NFT back to the manager | $0.05 |

**WHBAR association is not needed** and the account never holds WHBAR or grants a WHBAR allowance (see the
next section). Associations and allowances can be done natively (`HieroExecutor`, exact HAPI fees) or through
the HTS facades from the EVM path (`associate()` per HIP-719, ERC-20 `approve`, ERC-721 `setApprovalForAll`).
The relay estimates ~0.82M gas for each facade call, so the native path is cheaper and more predictable.

Keep a HBAR reserve for gas: 5 HBAR on mainnet and 20 on testnet by default (`gasReserveHbar`).

## How HBAR moves (checked against the periphery source and live calls)

- **Mint / increase:** the WHBAR side is paid in native HBAR as `msg.value`. The manager first pays the
  factory **mint fee** (`mintFee()` = 5e8 tinycents = **$0.05**, converted with the 0x168 exchange-rate
  system contract, plus 1 tinybar) to the pool. Then `pay()` wraps exactly the HBAR the pool pulls. If
  `msg.value` does not cover amount + fee, `pay()` falls back to `transferFrom(WHBAR)` from the account and
  the call reverts with `TOKEN_NOT_ASSOCIATED_TO_ACCOUNT`. `buildOpen` sends amount + fee + 10% of the fee;
  `refundETH` in the same multicall returns the rest.
- **Collect / close:** the manager is associated with WHBAR but **not with USDC**, so a single
  `collect(recipient = 0x0)` cannot work. The plans use the same pattern as the SaucerSwap web app:
  `collect(token side -> account)`, `collect(WHBAR side -> manager)`, then `unwrapWHBAR(0, account)`.
  The documentation example (`collect(recipient = user)` + `unwrapWHBAR`) actually sends WHBAR to the user
  and unwraps nothing.
- **Swaps:** HBAR in = `exactInput` with `msg.value` + `refundETH`. HBAR out = `exactInput(recipient = router)`
  + `unwrapWHBAR(minOut, account)`.
- SaucerSwap's WHBAR advisory: never grant allowances to the WHBAR contract and avoid open WHBAR allowances
  while holding WHBAR. The patterns above satisfy both.

## Gas and cost

Hedera charges **gas used** (a sample mint: 333,632 gas used of a 1.1M limit, charged 56.4M tinybar at
173 tinybar/gas), not a share of the limit. Gas price on 2026-12-03 is about **169–177 tinybar/gas**
(`eth_gasPrice` 1.69e12 weibar). At HBAR $0.048, 1M gas is about **$0.082**.

Measured from the last 200 position-manager calls and 100 router calls on mainnet, plus simulations of
this package's own calldata:

| Operation (multicall) | Gas used (observed) | Our simulation | Gas limit set | Cost at $0.048/HBAR |
|---|---|---|---|---|
| open: `mint` + `refundETH` | median 681k–705k, max 783k | not simulable (see gotchas) | 1.0M | ~$0.06 + $0.05 mint fee = **~$0.11** |
| increase: `increaseLiquidity` + `refundETH` | 234k–299k | — | 450k | ~$0.02 + $0.05 fee |
| collect: 2x `collect` + `unwrapWHBAR` | median 944k, max 1.01M | 1.05M (mainnet), 1.11–1.15M (testnet) | 1.3M | **~$0.08** |
| close: `decreaseLiquidity` + 2x `collect` + `unwrapWHBAR` (+ `burn`) | median 1.00M, max 1.03M | 1.11M (no burn) | 1.4M | **~$0.09** |
| swap HBAR -> USDC: `exactInput` + `refundETH` | ~197k | 209k | 400k | **~$0.017** |
| swap USDC -> HBAR: `exactInput` + `unwrapWHBAR` | ~140k swap + ~0.8M unwrap (est.) | — | 1.3M | ~$0.08 |
| rebalance = close + swap + open | | | | **~$0.21–0.29** |
| one-time setup (HAPI) | | | | **~$0.25** |

Most of the collect/close cost is `unwrapWHBAR`: the approve precompile inside it is priced like a HAPI
allowance (~$0.05 of gas). A single `collect` straight to an account associated with WHBAR costs ~143k gas
(~$0.012) but leaves WHBAR in the wallet, which runs into the WHBAR advisory.

## Economics, stated plainly

`estimateEconomics()` uses: fees/day = V24 x fee x LP share x L / (L_active + L); loss-versus-rebalancing
LVR/day = sigma_d^2 x L x sqrt(P) / 4; expected time in range = (half-width in log price / sigma_d)^2;
rebalance cost amortised over that time. Live inputs on 2026-12-03 were V24 $1.18M, sigma_d 5.5% and the
costs above:

| Capital | Best width | Fees/day | LVR/day | Net/day after rebalancing |
|---|---|---|---|---|
| $10 | ~8,000 bps (±40%) | $0.043 | $0.028 | **+$0.006** (about break-even) |
| $25 | ~4,000 bps | $0.18 | $0.12 | +$0.04 |
| $50 | ~1,200 bps | $1.05 | $0.68 | +$0.14 |
| $100 | ~600 bps | $3.94 | $2.58 | +$0.54 |

At $5–10 the fixed gas and mint fees dominate. A $10 maker in a ±3% range earns about $0.30/day in fees but
loses money net (−$0.40/day at sigma_d 5.5%). It only survives with wide ranges, and it is about flat even
then. The decision record carries `econ` and a `widthScan` so the advisor and the audit trail see this. LARI
incentive airdrops (SAUCE/HBAR every two weeks to in-range liquidity) are not modelled; they would be booked
as `lp-rewards` revenue.

## Decision layer

- Width proposal: `2 x volMultiplier x sigma_hourly x sqrt(horizon)`, horizon defaults to the 6h epoch, clamped
  to `[genome.widthBps / 2, genome.widthBps x 2]` and never below two tick spacings.
- Rebalance trigger: price beyond `(1 - rebalanceTriggerFrac)` of the half-width, or the target width differing
  from the current one by more than 2x. A rebalance is proposed only if expected fees until the next exit
  are at least `minRebalanceEdge` x its cost; otherwise the position is held.
- Collect when uncollected fees are at least `minFeesToCollectMultiple` x the collect cost.
- `llmAdvice(context)` gets the inputs, bounds, proposal, `econ`, `widthScan` and the allowed actions. Its
  width is clamped. It may veto an open (`hold`) or pick `hold`/`rebalance`/`close` on a live position; it
  cannot open, collect or exceed limits. It has a timeout (20s default), and on failure the proposal stands.
- Guardrails, all recorded: `oracle-present`, `oracle-fresh` (26h; the feed heartbeat is 24h),
  `oracle-deviation` (pool HBAR/USD vs Chainlink, 150 bps), `twap-deviation` (spot vs 30-min TWAP),
  `min-rebalance-interval`, `gas-budget` (rolling 24h USD), `max-position-usd`, `min-deposit` and `gas-reserve`.
  A blocking failure turns any price-sensitive action into `hold`.
- `toHcsMessage()` packs the record into ≤1024 bytes (one HCS chunk).

## Accounting

| Flow | BookEntry | Class |
|---|---|---|
| Fees collected (also the fee part of a close) | `revenue` / `lp-fees`, counterparty = pool id | `external` |
| Charged network fee of every tx | `cost` / `gas` | `network` |
| SaucerSwap mint fee | `cost` / `lp-mint-fee`, counterparty = factory | `vendor` |
| Swap fee + price impact vs mid | `cost` / `swap-cost`, counterparty = pool | `external` |
| Principal into / out of a position | `capital-out` / `lp-deposit`, `capital-in` / `lp-withdraw` | `internal` |

Fee and principal are separated on-chain from the multicall return data (`decreaseLiquidity` returns the
principal, the `collect`s return principal + fees). Impermanent loss and inventory are only marked to
market (`markToMarket()`), never booked. `txRef` is the Hedera transaction id from the mirror node.

## Gotchas

1. **Mainnet QuoterV2 is unreachable on public endpoints.** hashio answers "contract … is blacklisted" and
   the public mainnet mirror `/contracts/call` answers 429 for it (other calls work). `quote()` therefore replays
   the swap locally over live `tickBitmap`/`ticks` reads. It matched a simulated router swap on mainnet and
   QuoterV2 on testnet to the unit.
2. The mirror-node simulator cannot reproduce the LP NFT serial, so simulated mints stop at
   `INVALID_NFT_ID` *after* `pool.mint` succeeded. The dry-run executor labels that case. Open costs come from
   observed history.
3. `burn` needs an NFT allowance to the manager; without it, close with `burn: false` (the empty NFT costs
   nothing to keep).
4. JSON-RPC values are weibar: 1 tinybar = 1e10 weibar. The EVM sees tinybar.
5. `feeProtocol` is per pool. Pool 9 runs 4/4 (LPs keep 75%), not the 5/6 default in the docs.
6. Fee tier 1500 / spacing 30 is SaucerSwap-specific; `@uniswap/v3-sdk` has no such `FeeAmount`.
7. `/v2/pools/conversionRates/{id}` prices are token0 in token1, decimal-adjusted (HBAR per USDC for pool 9).
   `/stats/hbarHistoricalPrices` returns `price`, not the documented `priceUsd`.
8. Thin pools have flat candles; `readMarket` then falls back to mirror-node Swap events.
9. The Chainlink HBAR/USD feed moves on 0.5% deviation or 24h. A 150 bps deviation limit leaves room for that
   lag plus the pool fee. It measured 37 bps during testing.
10. `@uniswap/v3-sdk` is a dev dependency only (cross-checks). Its ESM build does not load in Node, so tests
    `require()` it, and it pulls hardhat into the dev tree.

## Testnet end-to-end run (not yet executed: accounts unfunded)

1. Create an ECDSA account with alias and fund it (portal faucet: 100 HBAR per day).
2. `planSetup()` with `HieroExecutor`: associate `0.0.5449` + `0.0.1310436`, approve `0.0.5449` to
   `0.0.1308184` and `0.0.1414040`, approve NFTs to `0.0.1308184`.
3. Swap ~40 HBAR into testnet USDC on pool 91 (`buildSwap`, HBAR in), then `decide` -> `open`.
4. Generate fees with swaps from a second account (booked as `demo`, not revenue), then `collect`,
   `rebalance` and `close`, and check every `BookEntry.txRef` on the mirror node.

## Tests

`pnpm test` runs unit tests (math vs `@uniswap/v3-sdk`, swap replay, decide/guardrails/advice, plans, books)
and read-only live tests against mainnet and testnet. The live tests need no keys or funds, and
`MAKER_SKIP_LIVE=1` skips them.
