/**
 * Local exact-input swap simulation: the UniswapV3Pool.swap loop, including the tick-bitmap
 * word stepping, so results match the chain to the unit. Used for quotes because the mainnet
 * QuoterV2 is not reachable through the public relay.
 */
import { MAX_SQRT_RATIO, MAX_TICK, MIN_SQRT_RATIO, MIN_TICK, computeSwapStep, getSqrtRatioAtTick, getTickAtSqrtRatio } from "./core.js";

export interface TickSource {
  /** pool.tickBitmap(wordPos) */
  bitmapWord(wordPos: number): Promise<bigint>;
  /** pool.ticks(tick).liquidityNet */
  liquidityNet(tick: number): Promise<bigint>;
}

/** In-memory tick source built from a list of initialized ticks (tests, cached snapshots). */
export class StaticTickSource implements TickSource {
  private words = new Map<number, bigint>();
  private nets = new Map<number, bigint>();
  constructor(
    ticks: { tick: number; liquidityNet: bigint }[],
    private spacing: number,
  ) {
    for (const t of ticks) {
      if (t.tick % spacing !== 0) throw new Error(`tick ${t.tick} not on spacing ${spacing}`);
      const compressed = t.tick / spacing;
      const word = compressed >> 8;
      const bit = compressed & 255;
      this.words.set(word, (this.words.get(word) ?? 0n) | (1n << BigInt(bit)));
      this.nets.set(t.tick, t.liquidityNet);
    }
  }
  async bitmapWord(w: number) {
    return this.words.get(w) ?? 0n;
  }
  async liquidityNet(t: number) {
    return this.nets.get(t) ?? 0n;
  }
}

function msb(x: bigint): number {
  return x.toString(2).length - 1;
}
function lsb(x: bigint): number {
  let i = 0;
  while (((x >> BigInt(i)) & 1n) === 0n) i++;
  return i;
}

/** TickBitmap.nextInitializedTickWithinOneWord */
export async function nextInitializedTickWithinOneWord(
  src: TickSource,
  tick: number,
  spacing: number,
  lte: boolean,
): Promise<{ next: number; initialized: boolean }> {
  let compressed = Math.trunc(tick / spacing);
  if (tick < 0 && tick % spacing !== 0) compressed--;
  if (lte) {
    const wordPos = compressed >> 8;
    const bitPos = compressed & 255;
    const mask = (1n << BigInt(bitPos)) - 1n + (1n << BigInt(bitPos));
    const masked = (await src.bitmapWord(wordPos)) & mask;
    const initialized = masked !== 0n;
    const next = initialized ? (compressed - (bitPos - msb(masked))) * spacing : (compressed - bitPos) * spacing;
    return { next, initialized };
  }
  const c1 = compressed + 1;
  const wordPos = c1 >> 8;
  const bitPos = c1 & 255;
  const mask = ~((1n << BigInt(bitPos)) - 1n) & ((1n << 256n) - 1n);
  const masked = (await src.bitmapWord(wordPos)) & mask;
  const initialized = masked !== 0n;
  const next = initialized ? (c1 + (lsb(masked) - bitPos)) * spacing : (c1 + (255 - bitPos)) * spacing;
  return { next, initialized };
}

export interface PoolSwapState {
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  fee: number;
  tickSpacing: number;
}

export interface SwapResult {
  amountIn: bigint; // incl. fee
  amountOut: bigint;
  feePaid: bigint;
  sqrtPriceAfter: bigint;
  tickAfter: number;
  ticksCrossed: number;
  /** true if the swap ran out of liquidity before consuming the input */
  partial: boolean;
}

export async function simulateExactInput(
  pool: PoolSwapState,
  src: TickSource,
  zeroForOne: boolean,
  amountIn: bigint,
  sqrtPriceLimitX96?: bigint,
): Promise<SwapResult> {
  if (amountIn <= 0n) throw new Error("amountIn must be > 0");
  const limit = sqrtPriceLimitX96 ?? (zeroForOne ? MIN_SQRT_RATIO + 1n : MAX_SQRT_RATIO - 1n);
  let remaining = amountIn;
  let out = 0n;
  let fees = 0n;
  let sqrtP = pool.sqrtPriceX96;
  let tick = pool.tick;
  let liquidity = pool.liquidity;
  let crossed = 0;
  let guard = 0;
  while (remaining !== 0n && sqrtP !== limit) {
    if (++guard > 10_000) throw new Error("swap loop did not terminate");
    const start = sqrtP;
    let { next, initialized } = await nextInitializedTickWithinOneWord(src, tick, pool.tickSpacing, zeroForOne);
    if (next < MIN_TICK) next = MIN_TICK;
    else if (next > MAX_TICK) next = MAX_TICK;
    const sqrtNext = getSqrtRatioAtTick(next);
    const target = (zeroForOne ? sqrtNext < limit : sqrtNext > limit) ? limit : sqrtNext;
    const step = computeSwapStep(sqrtP, target, liquidity, remaining, pool.fee);
    sqrtP = step.sqrtNext;
    remaining -= step.amountIn + step.feeAmount;
    out += step.amountOut;
    fees += step.feeAmount;
    if (sqrtP === sqrtNext) {
      if (initialized) {
        let net = await src.liquidityNet(next);
        if (zeroForOne) net = -net;
        liquidity += net;
        crossed++;
      }
      tick = zeroForOne ? next - 1 : next;
    } else if (sqrtP !== start) {
      tick = getTickAtSqrtRatio(sqrtP);
    }
  }
  return {
    amountIn: amountIn - remaining,
    amountOut: out,
    feePaid: fees,
    sqrtPriceAfter: sqrtP,
    tickAfter: tick,
    ticksCrossed: crossed,
    partial: remaining !== 0n,
  };
}
