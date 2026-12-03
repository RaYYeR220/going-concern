import type { MakerGenome } from "@going-concern/core";
import { createPublicClient, http, type PublicClient } from "viem";
import type { MakerState } from "../../src/decide.js";
import { MAINNET } from "../../src/networks.js";
import type { MakerContext } from "../../src/plan.js";
import type { PoolSnapshot, PositionSnapshot } from "../../src/pool.js";
import { getAmountsForLiquidity, getSqrtRatioAtTick } from "../../src/math/core.js";
import { sqrtPriceX96ToPrice } from "../../src/math/price.js";

/** Mainnet HBAR/USDC pool 9 as read on 2026-12-03 */
export function pool9(tick = 76294, sqrtPriceX96 = 3593522214710721796770008404348n): PoolSnapshot {
  const price01 = sqrtPriceX96ToPrice(sqrtPriceX96, 6, 8);
  return {
    network: "mainnet",
    poolId: 9,
    contractId: "0.0.3964804",
    address: MAINNET.defaultPool.address,
    fee: 1500,
    tickSpacing: 30,
    token0: MAINNET.defaultPool.token0,
    token1: MAINNET.defaultPool.token1,
    whbarIndex: 1,
    valuation: "usd-par",
    sqrtPriceX96,
    tick,
    liquidity: 51435091727466n,
    feeGrowthGlobal0X128: 3038888034640559403003054622100624947n,
    feeGrowthGlobal1X128: 2194963593434015752884439642960215851526n,
    feeProtocol: 68,
    observationCardinality: 1200,
    lpFeeShare: 0.75,
    price01,
    hbarUsdFromPool: 1 / price01,
    readAt: 1796292000,
  };
}

export const genome: MakerGenome = {
  species: "maker",
  widthBps: 600,
  rebalanceTriggerFrac: 0.2,
  volLookbackHours: 24,
  volMultiplier: 1.5,
  deployFrac: 0.9,
};

export const ACCOUNT = { accountId: "0.0.9999999", evmAddress: "0x1111111111111111111111111111111111111111" as const };

export function ctxFor(pool = pool9()): MakerContext {
  return {
    net: MAINNET,
    poolConfig: MAINNET.defaultPool,
    pool,
    account: ACCOUNT,
    cost: { gasPriceTinybar: 169, hbarUsd: 1 / pool.price01, mintFeeUsd: 0.05 },
    rate: { centEquivalent: 487, hbarEquivalent: 100, expirationTime: 0, hbarUsd: 0.0487 },
    mintFeeTinybar: 102_669_405n,
    now: 1796292000,
    client: createPublicClient({ transport: http("http://127.0.0.1:1") }) as PublicClient,
  };
}

export function position(pool: PoolSnapshot, tickLower: number, tickUpper: number, liquidity: bigint, uncollected0 = 0n, uncollected1 = 0n): PositionSnapshot {
  const a = getAmountsForLiquidity(pool.sqrtPriceX96, getSqrtRatioAtTick(tickLower), getSqrtRatioAtTick(tickUpper), liquidity);
  return {
    serial: 4242n,
    owner: ACCOUNT.evmAddress,
    token0: pool.token0.address,
    token1: pool.token1.address,
    fee: pool.fee,
    tickLower,
    tickUpper,
    liquidity,
    tokensOwed0: 0n,
    tokensOwed1: 0n,
    uncollected0,
    uncollected1,
    amount0: a.amount0,
    amount1: a.amount1,
    inRange: pool.tick >= tickLower && pool.tick < tickUpper,
  };
}

export function state(over: Partial<MakerState> = {}): MakerState {
  const pool = over.pool ?? pool9();
  const hbarUsd = 1 / pool.price01;
  return {
    agent: "g0-test",
    network: "mainnet",
    now: 1796292000,
    pool,
    twapTick: pool.tick - 5,
    oracle: { source: "chainlink", feed: MAINNET.chainlinkHbarUsd, priceUsd: hbarUsd * 1.001, updatedAt: 1796292000 - 600, roundId: 1n },
    market: { vol: { sigmaHourly: 0.0073, sigmaDaily: 0.0358, samples: 167, lookbackHours: 24, source: "saucerswap-candles" }, volume24hUsd: 1_141_046, candles: 48 },
    position: null,
    inventory: { hbarTinybar: 400n * 10n ** 8n, token: 6_000_000n }, // 400 HBAR (~$19.5) + 6 USDC
    history: { lastRebalanceAt: null, lastCollectAt: null, gasSpentUsd24h: 0 },
    cost: { gasPriceTinybar: 169, hbarUsd, mintFeeUsd: 0.05 },
    hbarUsd,
    ...over,
  };
}
