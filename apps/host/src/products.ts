import { publicError } from "./errors.js";
/**
 * Live context sold by the "defi-brief" product: a compact snapshot of the
 * largest SaucerSwap V2 pools, fetched at answer time so it is never stale.
 */
let cache: { text: string; at: number } | null = null;

interface PoolToken {
  symbol: string;
  priceUsd: number;
  decimals: number;
}
interface Pool {
  id: number;
  fee: number;
  tokenA: PoolToken;
  tokenB: PoolToken;
  inTopPools?: boolean;
  amountA: string;
  amountB: string;
}

export async function liveDefiContext(): Promise<string> {
  if (cache && Date.now() - cache.at < 120_000) return cache.text;
  try {
    const res = await fetch("https://api.saucerswap.finance/v2/pools", { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error(String(res.status));
    const pools = (await res.json()) as Pool[];
    const rows = pools
      .filter((p) => p.inTopPools)
      .map((p) => {
        const tvl =
          (Math.abs(Number(p.amountA)) / 10 ** p.tokenA.decimals) * p.tokenA.priceUsd +
          (Math.abs(Number(p.amountB)) / 10 ** p.tokenB.decimals) * p.tokenB.priceUsd;
        return { p, tvl };
      })
      .sort((a, b) => b.tvl - a.tvl)
      .slice(0, 10)
      .map(
        ({ p, tvl }) =>
          `${p.tokenA.symbol}/${p.tokenB.symbol} fee ${(p.fee / 10_000).toFixed(2)}% tvl≈$${Math.round(tvl).toLocaleString("en-US")} ` +
          `${p.tokenA.symbol}=$${p.tokenA.priceUsd.toPrecision(4)} ${p.tokenB.symbol}=$${p.tokenB.priceUsd.toPrecision(4)}`,
      );
    const text = `${new Date().toISOString()}\n${rows.join("\n")}`;
    cache = { text, at: Date.now() };
    return text;
  } catch (e) {
    return `(live market data unavailable: ${publicError(e, 80)}; answer from general knowledge and say so)`;
  }
}
