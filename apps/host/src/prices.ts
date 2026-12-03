/**
 * HBAR/USD for valuing HBAR-denominated entries and quoting HBAR prices.
 * Source: SaucerSwap's public API (mainnet pools), cached for a minute.
 * If it can't be read we refuse to quote in HBAR rather than guess.
 */
const WHBAR_MAINNET = "0.0.1456986";
let cache: { usd: number; at: number } | null = null;

export async function hbarUsd(): Promise<number> {
  if (cache && Date.now() - cache.at < 60_000) return cache.usd;
  const res = await fetch(`https://api.saucerswap.finance/tokens/${WHBAR_MAINNET}`, {
    headers: { accept: "application/json" },
  });
  if (!res.ok) throw new Error(`price source answered ${res.status}`);
  const body = (await res.json()) as { priceUsd?: number };
  const usd = Number(body.priceUsd);
  if (!Number.isFinite(usd) || usd <= 0) throw new Error("price source returned no HBAR price");
  cache = { usd, at: Date.now() };
  return usd;
}

/** USDC micros → tinybars at the current price, rounded up so the agent never undercharges */
export async function microsToTinybar(micros: bigint): Promise<bigint> {
  const usd = await hbarUsd();
  // tinybar = micros/1e6 USD / usd per HBAR * 1e8
  const tinybar = (Number(micros) * 100) / usd;
  return BigInt(Math.ceil(tinybar));
}

export async function tinybarToMicros(tinybar: bigint): Promise<bigint> {
  const usd = await hbarUsd();
  return BigInt(Math.floor((Number(tinybar) * usd) / 100));
}
