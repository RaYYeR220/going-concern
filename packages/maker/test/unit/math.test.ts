import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import {
  MAX_SQRT_RATIO,
  MAX_TICK,
  MIN_SQRT_RATIO,
  MIN_TICK,
  Q96,
  getAmount0Delta,
  getAmount1Delta,
  getAmountsForLiquidity,
  getFeeGrowthInside,
  feesOwed,
  getLiquidityForAmounts,
  getSqrtRatioAtTick,
  getTickAtSqrtRatio,
  Q128,
} from "../../src/math/core.js";
import { nearestUsableTick, rangeAround, rangeWidthBps, tickToPrice, sqrtPriceX96ToPrice, priceToTick } from "../../src/math/price.js";
import { StaticTickSource, simulateExactInput } from "../../src/math/swap.js";

// @uniswap/v3-sdk's ESM build cannot be imported by Node directly; its CJS build is fine.
const require = createRequire(import.meta.url);
const sdk = require("@uniswap/v3-sdk");
const core = require("@uniswap/sdk-core");
const JSBI = require("jsbi");

/** deterministic PRNG so failures are reproducible */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const J = (x: bigint) => JSBI.BigInt(x.toString());

describe("TickMath (exact port)", () => {
  it("matches the bounds", () => {
    expect(getSqrtRatioAtTick(MIN_TICK)).toBe(MIN_SQRT_RATIO);
    expect(getSqrtRatioAtTick(MAX_TICK)).toBe(MAX_SQRT_RATIO);
    expect(getSqrtRatioAtTick(0)).toBe(Q96);
    expect(() => getSqrtRatioAtTick(MAX_TICK + 1)).toThrow();
  });

  it("getSqrtRatioAtTick equals @uniswap/v3-sdk for 2000 random ticks", () => {
    const r = rng(1);
    for (let i = 0; i < 2000; i++) {
      const t = Math.floor(r() * (MAX_TICK - MIN_TICK + 1)) + MIN_TICK;
      expect(getSqrtRatioAtTick(t).toString()).toBe(sdk.TickMath.getSqrtRatioAtTick(t).toString());
    }
  });

  it("getTickAtSqrtRatio inverts getSqrtRatioAtTick and equals the SDK", () => {
    const r = rng(2);
    for (let i = 0; i < 1000; i++) {
      const t = Math.floor(r() * (MAX_TICK - MIN_TICK)) + MIN_TICK;
      const s = getSqrtRatioAtTick(t);
      expect(getTickAtSqrtRatio(s)).toBe(t);
      if (t < MAX_TICK - 1) {
        const mid = s + (getSqrtRatioAtTick(t + 1) - s) / 2n;
        expect(getTickAtSqrtRatio(mid)).toBe(t);
        expect(getTickAtSqrtRatio(mid)).toBe(sdk.TickMath.getTickAtSqrtRatio(J(mid)));
      }
    }
  });

  it("live HBAR/USDC pool 9 sample: slot0 sqrtPrice maps to its tick", () => {
    // read from mainnet slot0 on 2026-12-03
    expect(getTickAtSqrtRatio(3593522214710721796770008404348n)).toBe(76294);
  });
});

describe("SqrtPriceMath / LiquidityAmounts", () => {
  it("amount deltas equal the SDK", () => {
    const r = rng(3);
    for (let i = 0; i < 500; i++) {
      const a = getSqrtRatioAtTick(Math.floor(r() * 200_000) - 100_000);
      const b = getSqrtRatioAtTick(Math.floor(r() * 200_000) - 100_000);
      if (a === b) continue;
      const L = BigInt(Math.floor(r() * 1e15)) * 1000n + 1n;
      for (const up of [true, false]) {
        expect(getAmount0Delta(a, b, L, up).toString()).toBe(sdk.SqrtPriceMath.getAmount0Delta(J(a < b ? a : b), J(a < b ? b : a), J(L), up).toString());
        expect(getAmount1Delta(a, b, L, up).toString()).toBe(sdk.SqrtPriceMath.getAmount1Delta(J(a < b ? a : b), J(a < b ? b : a), J(L), up).toString());
      }
    }
  });

  it("getLiquidityForAmounts equals SDK maxLiquidityForAmounts(useFullPrecision=false)", () => {
    const r = rng(4);
    for (let i = 0; i < 500; i++) {
      const lo = Math.floor(r() * 100_000) - 50_000;
      const hi = lo + 30 + Math.floor(r() * 5000);
      const cur = lo - 2000 + Math.floor(r() * (hi - lo + 4000));
      const sp = getSqrtRatioAtTick(cur);
      const a = getSqrtRatioAtTick(lo);
      const b = getSqrtRatioAtTick(hi);
      const a0 = BigInt(Math.floor(r() * 1e12));
      const a1 = BigInt(Math.floor(r() * 1e14));
      const ours = getLiquidityForAmounts(sp, a, b, a0, a1);
      const theirs = sdk.maxLiquidityForAmounts(J(sp), J(a), J(b), J(a0), J(a1), false);
      expect(ours.toString()).toBe(theirs.toString());
    }
  });

  it("deposit amounts never exceed what the liquidity was computed from", () => {
    const sp = getSqrtRatioAtTick(76294);
    const a = getSqrtRatioAtTick(75990);
    const b = getSqrtRatioAtTick(76590);
    const L = getLiquidityForAmounts(sp, a, b, 5_000_000n, 102n * 10n ** 8n);
    const pulled = getAmountsForLiquidity(sp, a, b, L, true);
    expect(pulled.amount0 <= 5_000_000n).toBe(true);
    expect(pulled.amount1 <= 102n * 10n ** 8n).toBe(true);
  });
});

describe("fee growth", () => {
  it("inside growth handles below / inside / above and wraps mod 2^256", () => {
    const g = 1000n * Q128;
    // inside: everything not outside
    expect(getFeeGrowthInside(10, 0, 20, 100n * Q128, 50n * Q128, g)).toBe(850n * Q128);
    // price above range: inside = upper.outside - lower.outside (mod)
    expect(getFeeGrowthInside(30, 0, 20, 100n * Q128, 300n * Q128, g)).toBe(200n * Q128);
    // owed fees on 1e18 liquidity for growth of 5e-12 per unit
    const d = 5n * Q128 / 1_000_000_000_000n;
    expect(feesOwed(10n ** 18n, d + 7n, 7n)).toBe(4_999_999n);
    // wrap-around snapshot (inside decreased past zero)
    expect(feesOwed(Q128, 1n, (1n << 256n) - 1n)).toBe(2n);
  });
});

describe("price helpers", () => {
  it("pool 9 tick 76294 is ~20.5 HBAR per USDC", () => {
    const p = tickToPrice(76294, 6, 8);
    expect(p).toBeGreaterThan(20.4);
    expect(p).toBeLessThan(20.6);
    expect(Math.abs(sqrtPriceX96ToPrice(3593522214710721796770008404348n, 6, 8) / p - 1)).toBeLessThan(1e-4);
    expect(Math.abs(priceToTick(p, 6, 8) - 76294)).toBeLessThanOrEqual(1);
  });

  it("nearestUsableTick matches the SDK", () => {
    const r = rng(5);
    for (let i = 0; i < 300; i++) {
      const sp = [10, 30, 60, 200][i % 4]!;
      const t = Math.floor(r() * 1_700_000) - 850_000;
      expect(nearestUsableTick(t, sp)).toBe(sdk.nearestUsableTick(t, sp));
    }
  });

  it("rangeAround keeps the centre inside, on spacing, at least 2 spacings wide, close to the asked width", () => {
    const r = rng(6);
    for (let i = 0; i < 2000; i++) {
      const sp = [10, 30, 60, 200][i % 4]!;
      const center = Math.floor(r() * 400_000) - 200_000;
      const w = 20 + Math.floor(r() * 8000);
      const { tickLower, tickUpper } = rangeAround(center, w, sp);
      expect(tickLower % sp === 0).toBe(true);
      expect(tickUpper % sp === 0).toBe(true);
      expect(tickLower <= center && center < tickUpper).toBe(true);
      expect(tickUpper - tickLower).toBeGreaterThanOrEqual(2 * sp);
      const got = rangeWidthBps(tickLower, tickUpper);
      const minPossible = rangeWidthBps(0, 2 * sp);
      if (w > minPossible * 2) expect(Math.abs(got - w)).toBeLessThanOrEqual(rangeWidthBps(0, 2 * sp) + 1);
    }
  });
});

describe("swap simulation (pool.swap loop) vs @uniswap/v3-sdk Pool", () => {
  it("exact-input outputs match the SDK across tick crossings and word boundaries", async () => {
    const r = rng(7);
    const spacing = 60; // SDK only knows standard fee tiers; 3000/60 exercises the same loop
    let compared = 0;
    let crossed = 0;
    for (let k = 0; k < 6; k++) {
      // random initialized ticks with balanced liquidityNet, spanning several bitmap words
      const ticks: { tick: number; liquidityNet: bigint }[] = [];
      let active = 0n;
      const lows = new Set<number>();
      for (let i = 0; i < 25; i++) {
        const lo = (Math.floor(r() * 2000) - 1000) * spacing;
        const hi = lo + (1 + Math.floor(r() * 400)) * spacing;
        if (lows.has(lo) || lows.has(hi)) continue;
        lows.add(lo);
        lows.add(hi);
        const L = BigInt(Math.floor(r() * 1e12)) * 1_000_000n + 1n;
        ticks.push({ tick: lo, liquidityNet: L }, { tick: hi, liquidityNet: -L });
      }
      ticks.sort((a, b) => a.tick - b.tick);
      const merged = new Map<number, bigint>();
      for (const t of ticks) merged.set(t.tick, (merged.get(t.tick) ?? 0n) + t.liquidityNet);
      const list = [...merged.entries()].filter(([, n]) => n !== 0n).map(([tick, liquidityNet]) => ({ tick, liquidityNet }));
      const cur = (Math.floor(r() * 1000) - 500) * spacing + 7;
      for (const t of list) if (t.tick <= cur) active += t.liquidityNet;
      if (active <= 0n) continue;
      const sqrt = getSqrtRatioAtTick(cur);
      const T0 = new core.Token(1, "0x0000000000000000000000000000000000000001", 6);
      const T1 = new core.Token(1, "0x0000000000000000000000000000000000000002", 8);
      const sdkTicks = list.map((t) => new sdk.Tick({ index: t.tick, liquidityGross: J(t.liquidityNet < 0n ? -t.liquidityNet : t.liquidityNet), liquidityNet: J(t.liquidityNet) }));
      const sdkPool = new sdk.Pool(T0, T1, 3000, J(sqrt), J(active), cur, new sdk.TickListDataProvider(sdkTicks, spacing));
      const src = new StaticTickSource(list, spacing);
      for (const zeroForOne of [true, false]) {
        for (const amt of [10_000n, 10n ** 12n, 10n ** 17n]) {
          const ours = await simulateExactInput({ sqrtPriceX96: sqrt, tick: cur, liquidity: active, fee: 3000, tickSpacing: spacing }, src, zeroForOne, amt);
          let theirs: { amountOut: string; sqrt: string } | null = null;
          try {
            const [out, p] = await sdkPool.getOutputAmount(core.CurrencyAmount.fromRawAmount(zeroForOne ? T0 : T1, amt.toString()));
            theirs = { amountOut: out.quotient.toString(), sqrt: p.sqrtRatioX96.toString() };
          } catch {
            theirs = null; // SDK throws when liquidity runs out; ours returns partial
          }
          if (theirs && !ours.partial) {
            expect(ours.amountOut.toString()).toBe(theirs.amountOut);
            expect(ours.sqrtPriceAfter.toString()).toBe(theirs.sqrt);
            compared++;
            if (ours.ticksCrossed > 0) crossed++;
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(10);
    expect(crossed).toBeGreaterThan(2);
  });
});
