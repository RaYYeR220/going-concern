/**
 * Human-facing price helpers on top of the exact tick math. Prices here are floats and are
 * only used for decisions, logging and USD marks, never to compute on-chain amounts.
 */
import { MAX_TICK, MIN_TICK, Q96, getSqrtRatioAtTick, getTickAtSqrtRatio } from "./core.js";

const LN_1_0001 = Math.log(1.0001);

/** price of token0 denominated in token1, in whole-token units */
export function tickToPrice(tick: number, decimals0: number, decimals1: number): number {
  return Math.pow(1.0001, tick) * Math.pow(10, decimals0 - decimals1);
}

export function sqrtPriceX96ToPrice(sqrtPriceX96: bigint, decimals0: number, decimals1: number): number {
  // split to keep precision: (sqrt / 2^96)^2
  const s = Number(sqrtPriceX96) / Number(Q96);
  return s * s * Math.pow(10, decimals0 - decimals1);
}

/** largest tick whose price is <= the given token0-in-token1 price */
export function priceToTick(price: number, decimals0: number, decimals1: number): number {
  const raw = price / Math.pow(10, decimals0 - decimals1);
  const approx = Math.floor(Math.log(raw) / LN_1_0001);
  // refine against exact math to undo float error at boundaries
  const clamp = (t: number) => Math.max(MIN_TICK, Math.min(MAX_TICK - 1, t));
  let t = clamp(approx);
  const target = rawPriceToSqrtX96(raw);
  if (target !== null) {
    try {
      t = getTickAtSqrtRatio(target);
    } catch {
      /* keep approx */
    }
  }
  return t;
}

function rawPriceToSqrtX96(raw: number): bigint | null {
  if (!(raw > 0) || !Number.isFinite(raw)) return null;
  const s = Math.sqrt(raw);
  // scale in two steps to stay inside double precision
  const hi = BigInt(Math.floor(s * 2 ** 48));
  return hi << 48n;
}

export function minUsableTick(spacing: number): number {
  return Math.ceil(MIN_TICK / spacing) * spacing;
}
export function maxUsableTick(spacing: number): number {
  return Math.floor(MAX_TICK / spacing) * spacing;
}

export function nearestUsableTick(tick: number, spacing: number): number {
  const rounded = Math.round(tick / spacing) * spacing;
  if (rounded < minUsableTick(spacing)) return rounded + spacing;
  if (rounded > maxUsableTick(spacing)) return rounded - spacing;
  return rounded === 0 ? 0 : rounded; // avoid -0
}

/** bps width (total, lower to upper) of a tick range: (p_upper / p_lower - 1) * 1e4 */
export function rangeWidthBps(tickLower: number, tickUpper: number): number {
  return (Math.pow(1.0001, tickUpper - tickLower) - 1) * 1e4;
}

/** ticks of half-width for a total width in bps, symmetric in log space */
export function halfWidthTicks(widthBps: number): number {
  return Math.log(1 + widthBps / 1e4) / LN_1_0001 / 2;
}

/**
 * A usable [tickLower, tickUpper) range of roughly `widthBps` total width centred on `centerTick`.
 * Guarantees: both bounds are multiples of spacing, upper - lower >= 2 * spacing,
 * and centerTick is strictly inside (lower <= center < upper).
 */
export function rangeAround(centerTick: number, widthBps: number, spacing: number): { tickLower: number; tickUpper: number } {
  const half = Math.max(spacing, halfWidthTicks(widthBps));
  let tickLower = nearestUsableTick(Math.round(centerTick - half), spacing);
  let tickUpper = nearestUsableTick(Math.round(centerTick + half), spacing);
  if (tickLower > centerTick) tickLower -= spacing;
  if (tickUpper <= centerTick) tickUpper += spacing;
  if (tickUpper - tickLower < 2 * spacing) {
    if (centerTick - tickLower < tickUpper - centerTick) tickLower -= spacing;
    else tickUpper += spacing;
  }
  tickLower = Math.max(tickLower, minUsableTick(spacing));
  tickUpper = Math.min(tickUpper, maxUsableTick(spacing));
  return { tickLower, tickUpper };
}

export { getSqrtRatioAtTick, getTickAtSqrtRatio };
