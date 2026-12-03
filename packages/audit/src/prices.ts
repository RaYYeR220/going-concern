/**
 * HBAR/USD for valuing HBAR-denominated entries and quoting HBAR prices.
 * Primary source: the Hedera network's own exchange rate on the mainnet
 * mirror node (keyless, what the network itself charges fees with).
 * Fallback: SaucerSwap's public WHBAR price. If neither answers we refuse
 * to price in HBAR rather than guess.
 */
const WHBAR_MAINNET = "0.0.1456986";
let cache: { usd: number; at: number } | null = null;

async function fromNetwork(): Promise<number> {
  const res = await fetch("https://mainnet.mirrornode.hedera.com/api/v1/network/exchangerate", { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`exchange rate ${res.status}`);
  const r = (await res.json()) as { current_rate?: { cent_equivalent?: number; hbar_equivalent?: number } };
  const usd = Number(r.current_rate?.cent_equivalent) / Number(r.current_rate?.hbar_equivalent) / 100;
  if (!Number.isFinite(usd) || usd <= 0) throw new Error("no exchange rate");
  return usd;
}

async function fromSaucerSwap(): Promise<number> {
  const res = await fetch(`https://api.saucerswap.finance/tokens/${WHBAR_MAINNET}`, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`price source answered ${res.status}`);
  const usd = Number(((await res.json()) as { priceUsd?: number }).priceUsd);
  if (!Number.isFinite(usd) || usd <= 0) throw new Error("price source returned no HBAR price");
  return usd;
}

export async function hbarUsd(): Promise<number> {
  if (cache && Date.now() - cache.at < 60_000) return cache.usd;
  let usd: number;
  try {
    usd = await fromNetwork();
  } catch {
    usd = await fromSaucerSwap();
  }
  cache = { usd, at: Date.now() };
  return usd;
}

/** USDC micros → tinybars at the current price, rounded up so the agent never undercharges */
export async function microsToTinybar(micros: bigint): Promise<bigint> {
  const usd = await hbarUsd();
  return BigInt(Math.ceil((Number(micros) * 100) / usd));
}

export async function tinybarToMicros(tinybar: bigint): Promise<bigint> {
  const usd = await hbarUsd();
  return BigInt(Math.floor((Number(tinybar) * usd) / 100));
}
