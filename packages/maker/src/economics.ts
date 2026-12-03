/**
 * Cost model and expected-value estimates for a concentrated position. Gas figures are medians
 * and maxima of real SaucerSwap V2 calls on mainnet (mirror node, 2026-12-03, 200 calls), see NOTES.md.
 */
import { getAmountsForLiquidity, getSqrtRatioAtTick } from "./math/core.js";
import type { PoolSnapshot } from "./pool.js";

/** Expected gas used per operation (Hedera now charges gas used, not the limit). */
export const GAS_USED = {
  mint: 720_000n, // mint + refundETH: median 681k-705k, max 783k
  increase: 300_000n, // increaseLiquidity + refundETH: 234k-299k
  collect: 1_000_000n, // collect(token side) + collect(WHBAR side to NPM) + unwrapWHBAR: median 944k, max 1.01M
  close: 1_050_000n, // decrease + 2x collect + unwrapWHBAR + burn: median 1.00M, max 1.03M
  swapHbarIn: 200_000n, // exactInput + refundETH, HBAR -> token: ~197k
  swapTokenIn: 950_000n, // exactInput(recipient=router) + unwrapWHBAR, token -> HBAR: ~140k swap + ~800k unwrap
} as const;

/** Gas limits with headroom over the observed maxima. */
export const GAS_LIMIT = {
  mint: 1_000_000n,
  increase: 450_000n,
  collect: 1_300_000n,
  close: 1_400_000n,
  swapHbarIn: 400_000n,
  swapTokenIn: 1_300_000n,
} as const;

/** Native (HAPI) fees in USD, HIP-1261 simple fees */
export const NATIVE_FEE_USD = {
  tokenAssociatePerToken: 0.05,
  approveAllowance: 0.05,
  contractCallBase: 0.0, // gas only
};

/** SaucerSwap factory mint fee charged on every mint/increase: 5e8 tinycents = US$0.05 */
export const DEFAULT_MINT_FEE_USD = 0.05;

export interface CostModel {
  gasPriceTinybar: number; // ~169-177 on mainnet/testnet as of 2026-12-03
  hbarUsd: number;
  mintFeeUsd: number;
}

export function gasUsd(gas: bigint, m: CostModel): number {
  return (Number(gas) * m.gasPriceTinybar * m.hbarUsd) / 1e8;
}

export function gasTinybar(gas: bigint, m: Pick<CostModel, "gasPriceTinybar">): bigint {
  return gas * BigInt(Math.ceil(m.gasPriceTinybar));
}

export function opCostUsd(m: CostModel) {
  const swapAvg = (gasUsd(GAS_USED.swapHbarIn, m) + gasUsd(GAS_USED.swapTokenIn, m)) / 2;
  const open = gasUsd(GAS_USED.mint, m) + m.mintFeeUsd;
  const close = gasUsd(GAS_USED.close, m);
  return {
    open,
    collect: gasUsd(GAS_USED.collect, m),
    close,
    swapAvg,
    rebalance: close + swapAvg + open,
  };
}

/** USD price per whole token for [token0, token1] */
export function tokenUsdPrices(pool: PoolSnapshot, hbarUsd: number): [number, number] {
  const hbarIdx = pool.whbarIndex;
  const otherUsd =
    pool.valuation === "usd-par"
      ? 1
      : hbarIdx === 1
        ? pool.price01 * hbarUsd // token0 priced in WHBAR
        : hbarUsd / pool.price01; // token1 priced: price01 = token1 per WHBAR
  return hbarIdx === 1 ? [otherUsd, hbarUsd] : [hbarUsd, otherUsd];
}

export function amountsUsd(pool: PoolSnapshot, amount0: bigint, amount1: bigint, hbarUsd: number): number {
  const [p0, p1] = tokenUsdPrices(pool, hbarUsd);
  return (Number(amount0) / 10 ** pool.token0.decimals) * p0 + (Number(amount1) / 10 ** pool.token1.decimals) * p1;
}

const PROBE_L = 10n ** 18n;

/** Liquidity a position of `capitalUsd` gets in [tickLower, tickUpper) at the current price. */
export function liquidityForUsd(pool: PoolSnapshot, tickLower: number, tickUpper: number, capitalUsd: number, hbarUsd: number): bigint {
  const a = getAmountsForLiquidity(pool.sqrtPriceX96, getSqrtRatioAtTick(tickLower), getSqrtRatioAtTick(tickUpper), PROBE_L, true);
  const usdPerProbe = amountsUsd(pool, a.amount0, a.amount1, hbarUsd);
  if (!(usdPerProbe > 0)) return 0n;
  // float is fine here: ~15 significant digits on a value only used for sizing / estimates
  return BigInt(Math.floor((capitalUsd / usdPerProbe) * Number(PROBE_L)));
}

/** Amounts (smallest units) to deposit for `capitalUsd` in the range at the current price. */
export function amountsForUsd(pool: PoolSnapshot, tickLower: number, tickUpper: number, capitalUsd: number, hbarUsd: number) {
  const L = liquidityForUsd(pool, tickLower, tickUpper, capitalUsd, hbarUsd);
  const a = getAmountsForLiquidity(pool.sqrtPriceX96, getSqrtRatioAtTick(tickLower), getSqrtRatioAtTick(tickUpper), L, true);
  return { liquidity: L, amount0: a.amount0, amount1: a.amount1 };
}

export interface EconEstimate {
  capitalUsd: number;
  widthBps: number;
  liquidity: string;
  shareOfActive: number;
  feesUsdPerDay: number;
  lvrUsdPerDay: number;
  expectedInRangeDays: number;
  rebalanceCostUsd: number;
  collectCostUsd: number;
  /** fees - LVR - rebalance cost amortised over the expected time in range */
  netUsdPerDay: number;
}

/**
 * Expected economics of an in-range position.
 *  fees/day = V24 * fee * lpShare * L / (L_active + L)
 *  LVR/day  = sigma_d^2 * L * sqrt(P) / 4   (Milionis et al.; holds for concentrated ranges while in range)
 *  E[time in range] = a^2 / sigma_d^2 for a driftless walk from the centre with half-width a in log-price
 */
export function estimateEconomics(args: {
  pool: PoolSnapshot;
  tickLower: number;
  tickUpper: number;
  capitalUsd: number;
  hbarUsd: number;
  volume24hUsd: number;
  sigmaDaily: number;
  cost: CostModel;
}): EconEstimate {
  const { pool, tickLower, tickUpper, capitalUsd, hbarUsd, volume24hUsd, sigmaDaily, cost } = args;
  const L = liquidityForUsd(pool, tickLower, tickUpper, capitalUsd, hbarUsd);
  const share = Number(L) / (Number(pool.liquidity) + Number(L));
  const feesUsdPerDay = volume24hUsd * (pool.fee / 1e6) * pool.lpFeeShare * share;
  const sqrtPRaw = Number(pool.sqrtPriceX96) / 2 ** 96;
  const [, p1usd] = tokenUsdPrices(pool, hbarUsd);
  const sig = Number.isFinite(sigmaDaily) ? sigmaDaily : 0;
  const lvrToken1Raw = (sig * sig * Number(L) * sqrtPRaw) / 4;
  const lvrUsdPerDay = (lvrToken1Raw / 10 ** pool.token1.decimals) * p1usd;
  const halfLn = ((tickUpper - tickLower) / 2) * Math.log(1.0001);
  const expectedInRangeDays = sig > 0 ? Math.min(30, (halfLn / sig) ** 2) : 30;
  const ops = opCostUsd(cost);
  const netUsdPerDay = feesUsdPerDay - lvrUsdPerDay - ops.rebalance / Math.max(expectedInRangeDays, 1 / 24);
  return {
    capitalUsd,
    widthBps: Math.round((Math.pow(1.0001, tickUpper - tickLower) - 1) * 1e4),
    liquidity: L.toString(),
    shareOfActive: share,
    feesUsdPerDay,
    lvrUsdPerDay,
    expectedInRangeDays,
    rebalanceCostUsd: ops.rebalance,
    collectCostUsd: ops.collect,
    netUsdPerDay,
  };
}
