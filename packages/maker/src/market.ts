/**
 * Market data: realised volatility and volume from SaucerSwap's candle API (or, as a fallback,
 * from Swap events on the mirror node), and the Chainlink HBAR/USD feed as the oracle check.
 */
import { decodeEventLog, type Hex, type PublicClient } from "viem";
import { chainlinkAbi, poolAbi } from "./abi.js";
import { mirrorGet } from "./hedera.js";
import { sqrtPriceX96ToPrice } from "./math/price.js";
import { makeClient, type PoolSnapshot } from "./pool.js";
import type { NetworkConfig, PoolConfig } from "./networks.js";

export interface Candle {
  start: number; // unix s
  end: number;
  open: number; // token0 priced in token1 (whole units)
  high: number;
  low: number;
  close: number;
  volumeUsd: number;
  liquidityUsd: number;
}

export type CandleInterval = "FIVEMIN" | "HOUR" | "DAY" | "WEEK";
const INTERVAL_SEC: Record<CandleInterval, number> = { FIVEMIN: 300, HOUR: 3600, DAY: 86400, WEEK: 604800 };

/** GET /v2/pools/conversionRates/{poolId} — note: prices are token0 in token1, decimal-adjusted. */
export async function fetchPoolCandles(
  net: NetworkConfig,
  poolId: number,
  fromSec: number,
  toSec: number,
  interval: CandleInterval = "HOUR",
): Promise<Candle[]> {
  const url = `${net.saucerApi}/v2/pools/conversionRates/${poolId}?from=${fromSec}&to=${toSec}&interval=${interval}`;
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`saucerswap api ${res.status} ${url}`);
  const rows = (await res.json()) as {
    startTimestampSeconds: number;
    timestampSeconds: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volumeUsd: string;
    liquidityUsd: string;
  }[];
  return rows
    .map((r) => ({
      start: r.startTimestampSeconds,
      end: r.timestampSeconds,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volumeUsd: Number(r.volumeUsd),
      liquidityUsd: Number(r.liquidityUsd),
    }))
    .sort((a, b) => a.start - b.start);
}

export interface VolEstimate {
  /** stdev of hourly log returns */
  sigmaHourly: number;
  sigmaDaily: number;
  samples: number;
  lookbackHours: number;
  source: "saucerswap-candles" | "mirror-swaps" | "none";
}

/** Realised vol from close-to-close log returns, scaled to hourly. Needs >= 3 returns. */
export function realisedVol(candles: { start: number; close: number }[], intervalSec = 3600, source: VolEstimate["source"] = "saucerswap-candles"): VolEstimate {
  const closes = candles.filter((c) => c.close > 0 && Number.isFinite(c.close));
  const rets: number[] = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i]!.close / closes[i - 1]!.close));
  const lookbackHours = closes.length > 1 ? (closes.at(-1)!.start - closes[0]!.start) / 3600 : 0;
  if (rets.length < 3) return { sigmaHourly: NaN, sigmaDaily: NaN, samples: rets.length, lookbackHours, source: "none" };
  const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
  const variance = rets.reduce((s, x) => s + (x - mean) ** 2, 0) / (rets.length - 1);
  const perInterval = Math.sqrt(variance);
  const sigmaHourly = perInterval * Math.sqrt(3600 / intervalSec);
  return { sigmaHourly, sigmaDaily: sigmaHourly * Math.sqrt(24), samples: rets.length, lookbackHours, source };
}

export function volumeUsdLastHours(candles: Candle[], hours: number, nowSec = Math.floor(Date.now() / 1000)): number {
  return candles.filter((c) => c.end > nowSec - hours * 3600).reduce((s, c) => s + c.volumeUsd, 0);
}

export interface MarketSnapshot {
  vol: VolEstimate;
  volume24hUsd: number;
  candles: number;
}

export async function readMarket(net: NetworkConfig, pool: PoolConfig, lookbackHours: number, nowSec = Math.floor(Date.now() / 1000)): Promise<MarketSnapshot> {
  const hours = Math.max(lookbackHours, 24);
  const interval: CandleInterval = lookbackHours <= 12 ? "FIVEMIN" : "HOUR";
  const candles = await fetchPoolCandles(net, pool.poolId, nowSec - hours * 3600, nowSec, interval);
  const forVol = candles.filter((c) => c.start >= nowSec - lookbackHours * 3600);
  let vol = realisedVol(forVol, INTERVAL_SEC[interval]);
  if (vol.source === "none" || vol.sigmaHourly === 0) {
    // thin pools (testnet) have flat or missing candles: fall back to swap events
    const swaps = await fetchSwapPrices(net, pool, nowSec - lookbackHours * 3600).catch(() => []);
    vol = volFromSwapPrices(swaps, lookbackHours);
  }
  return { vol, volume24hUsd: volumeUsdLastHours(candles, 24, nowSec), candles: candles.length };
}

// ---------------------------------------------------------------- mirror-node swap events

export interface SwapPrice {
  timestamp: number;
  price01: number;
  tick: number;
}

/** Swap events of one pool since `sinceSec` (mirror node logs; paginated, newest first). */
export async function fetchSwapPrices(net: NetworkConfig, pool: PoolConfig, sinceSec: number, maxPages = 10): Promise<SwapPrice[]> {
  const topic0 = "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67";
  let next: string | null = `/api/v1/contracts/${pool.contractId}/results/logs?topic0=${topic0}&timestamp=gte:${sinceSec}&order=desc&limit=100`;
  const out: SwapPrice[] = [];
  for (let page = 0; next && page < maxPages; page++) {
    const j: { logs: { data: Hex; topics: Hex[]; timestamp: string }[]; links: { next: string | null } } = await mirrorGet(net, next);
    for (const l of j.logs) {
      try {
        const ev = decodeEventLog({ abi: poolAbi, data: l.data, topics: l.topics as [Hex, ...Hex[]] });
        if (ev.eventName !== "Swap") continue;
        out.push({
          timestamp: Number(l.timestamp.split(".")[0]),
          price01: sqrtPriceX96ToPrice(ev.args.sqrtPriceX96, pool.token0.decimals, pool.token1.decimals),
          tick: ev.args.tick,
        });
      } catch {
        /* not a Swap */
      }
    }
    next = j.links.next;
  }
  return out.sort((a, b) => a.timestamp - b.timestamp);
}

/** Hourly last-price buckets from swap prints, then close-to-close vol. */
export function volFromSwapPrices(swaps: SwapPrice[], lookbackHours: number): VolEstimate {
  const buckets = new Map<number, number>();
  for (const s of swaps) buckets.set(Math.floor(s.timestamp / 3600), s.price01);
  const series = [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([h, close]) => ({ start: h * 3600, close }));
  const v = realisedVol(series, 3600, "mirror-swaps");
  return { ...v, lookbackHours };
}

// ---------------------------------------------------------------- oracle

export interface OracleReading {
  source: "chainlink";
  feed: string;
  priceUsd: number;
  updatedAt: number;
  roundId: bigint;
}

export async function readChainlinkHbarUsd(net: NetworkConfig, client: PublicClient = makeClient(net)): Promise<OracleReading> {
  const [round, decimals] = await Promise.all([
    client.readContract({ address: net.chainlinkHbarUsd, abi: chainlinkAbi, functionName: "latestRoundData" }),
    client.readContract({ address: net.chainlinkHbarUsd, abi: chainlinkAbi, functionName: "decimals" }),
  ]);
  const [roundId, answer, , updatedAt] = round;
  if (answer <= 0n) throw new Error("chainlink: non-positive answer");
  return { source: "chainlink", feed: net.chainlinkHbarUsd, priceUsd: Number(answer) / 10 ** decimals, updatedAt: Number(updatedAt), roundId };
}

/** |a/b - 1| in bps */
export function deviationBps(a: number, b: number): number {
  return Math.abs(a / b - 1) * 1e4;
}

/** HBAR/USD the pool implies, or null when the pool has no USD leg (testnet). */
export function poolHbarUsd(pool: PoolSnapshot): number | null {
  return pool.hbarUsdFromPool;
}
