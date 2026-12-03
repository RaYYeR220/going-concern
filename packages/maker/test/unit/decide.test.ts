import { describe, expect, it } from "vitest";
import { decide, proposeWidthBps, toHcsMessage, widthBounds, type LlmAdviceContext } from "../../src/decide.js";
import { rangeWidthBps } from "../../src/math/price.js";
import { genome, pool9, position, state } from "./fixtures.js";

describe("width proposal", () => {
  const b = widthBounds(genome, 30);
  it("bounds are genome.widthBps / 2 .. * 2, never below two tick spacings", () => {
    expect(b).toEqual({ minWidthBps: 300, maxWidthBps: 1200 });
    expect(widthBounds({ ...genome, widthBps: 20 }, 30).minWidthBps).toBe(61); // 2 x 30 ticks = 60.2 bps
  });
  it("scales with vol and the genome multiplier, clamped", () => {
    // 2 * 1.5 * 0.0073 * sqrt(6) = 536 bps
    expect(proposeWidthBps(genome, 0.0073, 6, b)).toBe(536);
    expect(proposeWidthBps(genome, 0.001, 6, b)).toBe(300);
    expect(proposeWidthBps(genome, 0.05, 6, b)).toBe(1200);
    expect(proposeWidthBps(genome, NaN, 6, b)).toBe(600);
  });
});

describe("decide()", () => {
  it("opens a range around the price when flat and all guardrails pass", async () => {
    const r = await decide(state(), genome);
    expect(r.final.action).toBe("open");
    expect(r.final.tickLower! <= r.inputs.tick && r.inputs.tick < r.final.tickUpper!).toBe(true);
    expect(r.final.tickLower! % 30 === 0 && r.final.tickUpper! % 30 === 0).toBe(true);
    const w = rangeWidthBps(r.final.tickLower!, r.final.tickUpper!);
    expect(w).toBeGreaterThan(r.bounds.minWidthBps - 61);
    expect(w).toBeLessThan(r.bounds.maxWidthBps + 61);
    expect(r.final.depositUsd!).toBeLessThanOrEqual(10);
    expect(r.guardrails.every((c) => c.ok)).toBe(true);
    expect(r.econ!.feesUsdPerDay).toBeGreaterThan(0);
    expect(r.econ!.lvrUsdPerDay).toBeGreaterThan(0);
  });

  it("refuses to act when the pool deviates from Chainlink", async () => {
    const s = state();
    s.oracle = { ...s.oracle!, priceUsd: s.hbarUsd * 1.03 };
    const r = await decide(s, genome);
    expect(r.proposal.action).toBe("open");
    expect(r.final.action).toBe("hold");
    expect(r.guardrails.find((c) => c.name === "oracle-deviation")!.ok).toBe(false);
    expect(r.rationale).toMatch(/refused open: oracle-deviation/);
  });

  it("refuses on a stale or missing oracle (mainnet requires it)", async () => {
    const s = state();
    s.oracle = { ...s.oracle!, updatedAt: s.now - 30 * 3600 };
    expect((await decide(s, genome)).final.action).toBe("hold");
    expect((await decide(state({ oracle: null }), genome)).final.action).toBe("hold");
  });

  it("refuses when spot is far from the pool TWAP (manipulation guard)", async () => {
    const r = await decide(state({ twapTick: 76294 - 400 }), genome);
    expect(r.final.action).toBe("hold");
    expect(r.guardrails.find((c) => c.name === "twap-deviation")!.ok).toBe(false);
  });

  it("caps the deposit at maxPositionUsd and the genome deployFrac", async () => {
    const r = await decide(state({ inventory: { hbarTinybar: 100_000n * 10n ** 8n, token: 0n } }), genome, { guardrails: { maxPositionUsd: 7 } });
    expect(r.final.depositUsd).toBe(7);
    const small = await decide(state({ inventory: { hbarTinybar: 100n * 10n ** 8n, token: 0n } }), genome);
    // (100 HBAR - 5 reserve) * $0.0487 * 0.9 = ~$4.16
    expect(small.final.depositUsd!).toBeGreaterThan(4);
    expect(small.final.depositUsd!).toBeLessThan(4.3);
  });

  it("holds when capital is below the minimum deposit", async () => {
    const r = await decide(state({ inventory: { hbarTinybar: 20n * 10n ** 8n, token: 0n } }), genome);
    expect(r.final.action).toBe("hold");
    expect(r.proposal.reason).toMatch(/min deposit/);
  });

  it("proposes a rebalance when price leaves the inner band, but respects the min interval", async () => {
    const pool = pool9();
    const pos = position(pool, 76290 - 900, 76290 - 300, 10n ** 10n); // price above the range
    const s = state({ position: pos, history: { lastRebalanceAt: 1796292000 - 600, lastCollectAt: null, gasSpentUsd24h: 0 } });
    const r = await decide(s, genome, { guardrails: { minRebalanceEdge: 0 } });
    expect(r.proposal.action).toBe("rebalance");
    expect(r.final.action).toBe("hold");
    expect(r.guardrails.find((c) => c.name === "min-rebalance-interval")!.ok).toBe(false);
    const later = await decide({ ...s, history: { ...s.history, lastRebalanceAt: s.now - 7200 } }, genome, { guardrails: { minRebalanceEdge: 0 } });
    expect(later.final.action).toBe("rebalance");
  });

  it("does not rebalance when expected fees cannot pay for it", async () => {
    const pool = pool9();
    const pos = position(pool, 76290 - 900, 76290 - 300, 10n ** 10n);
    const s = state({ position: pos, market: { ...state().market, volume24hUsd: 1000 } });
    const r = await decide(s, genome);
    expect(r.proposal.action).toBe("hold");
    expect(r.proposal.reason).toMatch(/< 1x rebalance cost/);
  });

  it("collects when uncollected fees exceed the multiple of collect gas", async () => {
    const pool = pool9();
    const pos = position(pool, 76290 - 270, 76290 + 270, 2n * 10n ** 10n, 2_000_000n, 0n); // $2 of USDC fees
    const r = await decide(state({ position: pos }), genome);
    expect(r.final.action).toBe("collect");
  });

  it("enforces the daily gas budget", async () => {
    const r = await decide(state({ history: { lastRebalanceAt: null, lastCollectAt: null, gasSpentUsd24h: 0.99 } }), genome);
    expect(r.final.action).toBe("hold");
    expect(r.guardrails.find((c) => c.name === "gas-budget")!.ok).toBe(false);
  });
});

describe("llmAdvice hook", () => {
  const pool = pool9();
  const live = position(pool, 76290 - 270, 76290 + 270, 2n * 10n ** 10n);

  it("clamps the advised width to genome bounds and records it", async () => {
    let seen: LlmAdviceContext | null = null;
    const r = await decide(state(), genome, {
      llmAdvice: async (ctx) => {
        seen = ctx;
        return { widthBps: 99_999, rationale: "vol is spiking" };
      },
    });
    expect(seen!.bounds.maxWidthBps).toBe(1200);
    expect(seen!.allowedActions).toEqual(["hold"]);
    expect(r.final.action).toBe("open");
    expect(r.final.widthBps).toBe(1200);
    expect(r.advice.applied).toEqual({ widthBps: 1200 });
    expect(r.rationale).toMatch(/vol is spiking/);
  });

  it("may close a live position, but guardrails still apply", async () => {
    const ok = await decide(state({ position: live }), genome, { llmAdvice: async () => ({ action: "close", rationale: "regime change" }) });
    expect(ok.final.action).toBe("close");
    const s = state({ position: live });
    s.oracle = { ...s.oracle!, priceUsd: s.hbarUsd * 1.05 };
    const blocked = await decide(s, genome, { llmAdvice: async () => ({ action: "close", rationale: "regime change" }) });
    expect(blocked.final.action).toBe("hold");
  });

  it("cannot open or rebalance without a position; invalid actions are ignored", async () => {
    const r = await decide(state(), genome, { llmAdvice: async () => ({ action: "rebalance", rationale: "x" }) });
    expect(r.final.action).toBe("open");
    expect(r.advice.applied).toEqual({});
  });

  it("can veto an open with hold", async () => {
    const r = await decide(state(), genome, { llmAdvice: async () => ({ action: "hold", rationale: "wait for the US open" }) });
    expect(r.final.action).toBe("hold");
  });

  it("falls back to the proposal when the advisor throws or times out", async () => {
    const r1 = await decide(state(), genome, { llmAdvice: async () => { throw new Error("rate limited"); } });
    expect(r1.final.action).toBe("open");
    expect(r1.advice.error).toMatch(/rate limited/);
    const r2 = await decide(state(), genome, { adviceTimeoutMs: 20, llmAdvice: () => new Promise((res) => setTimeout(() => res({ action: "hold", rationale: "late" }), 500)) });
    expect(r2.final.action).toBe("open");
    expect(r2.advice.error).toMatch(/timed out/);
  });
});

describe("HCS record", () => {
  it("compacts to one 1024-byte HCS chunk of valid JSON", async () => {
    const r = await decide(state({ position: position(pool9(), 75990, 76590, 10n ** 10n) }), genome, {
      llmAdvice: async () => ({ action: "rebalance", widthBps: 800, rationale: "x".repeat(3000) }),
    });
    const msg = toHcsMessage(r);
    expect(new TextEncoder().encode(msg).length).toBeLessThanOrEqual(1024);
    const j = JSON.parse(msg);
    expect(j.t).toBe("mkr");
    expect(j.f[0]).toBe(r.final.action);
  });
});
