/**
 * Accounting. Only realised flows become BookEntry rows:
 *  - LP fees collected            -> revenue  "lp-fees"        external (paid by swappers)
 *  - network fees (gas)           -> cost     "gas"            network
 *  - SaucerSwap mint fee          -> cost     "lp-mint-fee"    vendor
 *  - swap fee + price impact      -> cost     "swap-cost"      external
 *  - principal into / out of LP   -> capital-out "lp-deposit" / capital-in "lp-withdraw", internal
 * Inventory moves and impermanent loss are marked to market separately and never booked as revenue.
 */
import type { Asset, BookEntry, Chain } from "@going-concern/core";
import { amountsUsd, tokenUsdPrices } from "./economics.js";
import type { Decoded, StepOutcome } from "./exec.js";
import type { PoolSnapshot, PositionSnapshot } from "./pool.js";
import type { NetworkConfig, TokenMeta } from "./networks.js";

export interface BookContext {
  agent: string;
  net: NetworkConfig;
  pool: PoolSnapshot;
  hbarUsd: number;
  at?: string;
}

const HBAR: Asset = { kind: "hbar" };

function assetFor(ctx: BookContext, idx: 0 | 1): { asset: Asset; decimals: number } {
  if (idx === ctx.pool.whbarIndex) return { asset: HBAR, decimals: 8 }; // WHBAR side is always settled as native HBAR
  const t: TokenMeta = idx === 0 ? ctx.pool.token0 : ctx.pool.token1;
  return { asset: { kind: "hts", tokenId: t.tokenId, decimals: t.decimals, symbol: t.symbol }, decimals: t.decimals };
}

export function usdMicros(amount: bigint, decimals: number, priceUsd: number): string {
  // amount * price * 1e6 / 10^decimals, computed with a fixed-point price to stay exact-ish for large amounts
  const priceMicros = BigInt(Math.round(priceUsd * 1e12)); // 1e-12 USD precision
  return ((amount * priceMicros) / 10n ** BigInt(decimals) / 1_000_000n).toString();
}

function entry(ctx: BookContext, o: StepOutcome, e: Omit<BookEntry, "v" | "agent" | "chain" | "txRef" | "at">): BookEntry {
  return {
    v: 1,
    agent: ctx.agent,
    chain: ctx.net.caip2 as Chain,
    txRef: o.txRef ?? o.evmHash ?? "dry-run",
    at: ctx.at ?? new Date().toISOString(),
    ...e,
  };
}

/** Book rows for one executed (and settled) step. */
export function entriesForOutcome(ctx: BookContext, o: StepOutcome, decoded: Decoded | null): BookEntry[] {
  const out: BookEntry[] = [];
  const prices = tokenUsdPrices(ctx.pool, ctx.hbarUsd);
  const tokenRow = (
    idx: 0 | 1,
    amount: bigint,
    kind: BookEntry["kind"],
    category: string,
    counterparty: string,
    counterpartyClass: BookEntry["counterpartyClass"],
    note?: string,
  ) => {
    if (amount <= 0n) return;
    const { asset, decimals } = assetFor(ctx, idx);
    out.push(entry(ctx, o, { kind, category, amount: amount.toString(), asset, counterparty, counterpartyClass, usdMicros: usdMicros(amount, decimals, prices[idx]), ...(note ? { note } : {}) }));
  };

  if (o.chargedTinybar !== undefined && o.chargedTinybar > 0n) {
    out.push(
      entry(ctx, o, {
        kind: "cost",
        category: "gas",
        amount: o.chargedTinybar.toString(),
        asset: HBAR,
        counterparty: "hedera-network",
        counterpartyClass: "network",
        usdMicros: usdMicros(o.chargedTinybar, 8, ctx.hbarUsd),
        note: o.gasUsed !== undefined ? `${o.step.label}; gas used ${o.gasUsed}` : o.step.label,
      }),
    );
  }
  if (!o.ok || !decoded) return out;
  const pool = ctx.pool.contractId;
  switch (decoded.op) {
    case "mint": {
      const step = o.step;
      if (step.kind === "contract-call" && step.meta.mintFeeTinybar) {
        const fee = BigInt(step.meta.mintFeeTinybar as string);
        out.push(entry(ctx, o, { kind: "cost", category: "lp-mint-fee", amount: fee.toString(), asset: HBAR, counterparty: ctx.net.contracts.factory, counterpartyClass: "vendor", usdMicros: usdMicros(fee, 8, ctx.hbarUsd), note: "SaucerSwap V2 position mint fee" }));
      }
      tokenRow(0, decoded.amount0, "capital-out", "lp-deposit", `lp:${decoded.serial}`, "internal", `principal into LP #${decoded.serial}`);
      tokenRow(1, decoded.amount1, "capital-out", "lp-deposit", `lp:${decoded.serial}`, "internal", `principal into LP #${decoded.serial}`);
      break;
    }
    case "collect":
      tokenRow(0, decoded.fees0, "revenue", "lp-fees", pool, "external", "swap fees earned");
      tokenRow(1, decoded.fees1, "revenue", "lp-fees", pool, "external", "swap fees earned");
      break;
    case "close": {
      const serial = o.step.kind === "contract-call" ? String(o.step.meta.serial) : "?";
      tokenRow(0, decoded.fees0, "revenue", "lp-fees", pool, "external", "swap fees earned");
      tokenRow(1, decoded.fees1, "revenue", "lp-fees", pool, "external", "swap fees earned");
      tokenRow(0, decoded.principal0, "capital-in", "lp-withdraw", `lp:${serial}`, "internal", `principal out of LP #${serial}`);
      tokenRow(1, decoded.principal1, "capital-in", "lp-withdraw", `lp:${serial}`, "internal", `principal out of LP #${serial}`);
      break;
    }
    case "swap": {
      if (o.step.kind !== "contract-call") break;
      const hbarIn = o.step.meta.hbarIn === true;
      const amountIn = BigInt(o.step.meta.amountIn as string);
      const inIdx: 0 | 1 = hbarIn ? ctx.pool.whbarIndex : ((1 - ctx.pool.whbarIndex) as 0 | 1);
      const outIdx: 0 | 1 = (1 - inIdx) as 0 | 1;
      const decIn = inIdx === 0 ? ctx.pool.token0.decimals : ctx.pool.token1.decimals;
      const decOut = outIdx === 0 ? ctx.pool.token0.decimals : ctx.pool.token1.decimals;
      const usdIn = (Number(amountIn) / 10 ** decIn) * prices[inIdx];
      const usdOut = (Number(decoded.amountOut) / 10 ** decOut) * prices[outIdx];
      const lossUsd = Math.max(0, usdIn - usdOut);
      const lossUnits = BigInt(Math.floor((lossUsd / prices[inIdx]) * 10 ** decIn));
      if (lossUnits > 0n) {
        const { asset } = assetFor(ctx, inIdx);
        out.push(entry(ctx, o, { kind: "cost", category: "swap-cost", amount: lossUnits.toString(), asset, counterparty: pool, counterpartyClass: "external", usdMicros: Math.round(lossUsd * 1e6).toString(), note: `fee + impact on ${amountIn} in, ${decoded.amountOut} out (vs oracle mid)` }));
      }
      break;
    }
    case "increase":
      break;
  }
  return out;
}

export interface MarkToMarket {
  at: string;
  serial: string | null;
  hbarUsd: number;
  /** principal in the position at the current price */
  positionUsd: number;
  /** earned, not yet collected (not revenue until collected) */
  uncollectedUsd: number;
  /** what the deposited amounts would be worth if simply held */
  hodlUsd: number;
  /** positionUsd - hodlUsd (<= 0 for a range position, ignoring fees) */
  impermanentLossUsd: number;
  inventoryUsd: number;
  totalUsd: number;
}

/** Mark a position and the wallet inventory to market. `basis` = amounts deposited at mint. */
export function markToMarket(
  pool: PoolSnapshot,
  position: PositionSnapshot | null,
  basis: { amount0: bigint; amount1: bigint } | null,
  inventory: { hbarTinybar: bigint; token: bigint },
  hbarUsd: number,
  at = new Date().toISOString(),
): MarkToMarket {
  const positionUsd = position ? amountsUsd(pool, position.amount0, position.amount1, hbarUsd) : 0;
  const uncollectedUsd = position ? amountsUsd(pool, position.uncollected0, position.uncollected1, hbarUsd) : 0;
  const hodlUsd = basis ? amountsUsd(pool, basis.amount0, basis.amount1, hbarUsd) : positionUsd;
  const inv0 = pool.whbarIndex === 0 ? inventory.hbarTinybar : inventory.token;
  const inv1 = pool.whbarIndex === 1 ? inventory.hbarTinybar : inventory.token;
  const inventoryUsd = amountsUsd(pool, inv0, inv1, hbarUsd);
  return {
    at,
    serial: position ? position.serial.toString() : null,
    hbarUsd,
    positionUsd,
    uncollectedUsd,
    hodlUsd,
    impermanentLossUsd: positionUsd - hodlUsd,
    inventoryUsd,
    totalUsd: positionUsd + uncollectedUsd + inventoryUsd,
  };
}
