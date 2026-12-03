import { describe, expect, it } from "vitest";
import { decodeFunctionData, encodeFunctionResult, getAddress, maxUint128, zeroAddress, type Hex } from "viem";
import { positionManagerAbi, swapRouterAbi } from "../../src/abi.js";
import { entriesForOutcome, markToMarket, usdMicros } from "../../src/books.js";
import { decodeStepResult, type StepOutcome } from "../../src/exec.js";
import { idToLongZero, longZeroToId, tinycentsToTinybars } from "../../src/hedera.js";
import { buildClose, buildCollect, buildOpen, buildSwap, planRebalance, planSetup, sizeDeposit, type Step } from "../../src/plan.js";
import { MAINNET } from "../../src/networks.js";
import { ACCOUNT, ctxFor, pool9, position } from "./fixtures.js";

type Call = Extract<Step, { kind: "contract-call" }>;
const inner = (step: Step, abi: typeof positionManagerAbi | typeof swapRouterAbi = positionManagerAbi) => {
  const c = step as Call;
  const outer = decodeFunctionData({ abi, data: c.data });
  expect(outer.functionName).toBe("multicall");
  return (outer.args![0] as Hex[]).map((d) => decodeFunctionData({ abi, data: d }));
};

describe("hedera helpers", () => {
  it("long-zero addresses round-trip", () => {
    expect(idToLongZero("0.0.4053945")).toBe(getAddress("0x00000000000000000000000000000000003ddbb9"));
    expect(longZeroToId("0x00000000000000000000000000000000003DDBB9")).toBe("0.0.4053945");
    expect(longZeroToId("0x698c07a555b642e87ad1d8ad526078bd5a3063f9")).toBeNull();
  });
  it("tinycents -> tinybars like HbarConversion", () => {
    // mint fee 5e8 tinycents ($0.05) at 4.87 cents/HBAR = ~1.0267 HBAR
    expect(tinycentsToTinybars(500_000_000n, { centEquivalent: 487, hbarEquivalent: 100, expirationTime: 0, hbarUsd: 0.0487 })).toBe(102_669_404n);
  });
});

describe("plan builders", () => {
  const ctx = ctxFor();
  it("open: mint + refundETH, HBAR side paid as value incl. mint fee", () => {
    const step = buildOpen(ctx, { tickLower: 76020, tickUpper: 76560, amount0Desired: 5_000_000n, amount1Desired: 100n * 10n ** 8n }) as Call;
    const calls = inner(step);
    expect(calls.map((c) => c.functionName)).toEqual(["mint", "refundETH"]);
    const p = calls[0]!.args![0] as { token0: string; token1: string; fee: number; recipient: string; amount0Min: bigint; amount1Min: bigint; tickLower: number };
    expect(getAddress(p.token0)).toBe(getAddress(MAINNET.defaultPool.token0.address));
    expect(p.fee).toBe(1500);
    expect(getAddress(p.recipient)).toBe(getAddress(ACCOUNT.evmAddress));
    expect(p.amount0Min <= 5_000_000n && p.amount1Min <= 100n * 10n ** 8n).toBe(true);
    expect(p.amount0Min > 0n && p.amount1Min > 0n).toBe(true);
    expect(step.valueTinybar).toBe(100n * 10n ** 8n + ctx.mintFeeTinybar + ctx.mintFeeTinybar / 10n);
    expect(step.to).toBe(idToLongZero(MAINNET.contracts.positionManager));
    expect(() => buildOpen(ctx, { tickLower: 76021, tickUpper: 76560, amount0Desired: 1n, amount1Desired: 1n })).toThrow(/multiples/);
  });

  it("collect: token side to the account, WHBAR side to the manager, then unwrap to the account", () => {
    const calls = inner(buildCollect(ctx, 77n));
    expect(calls.map((c) => c.functionName)).toEqual(["collect", "collect", "unwrapWHBAR"]);
    const a = calls[0]!.args![0] as { recipient: string; amount0Max: bigint; amount1Max: bigint; tokenSN: bigint };
    const b = calls[1]!.args![0] as { recipient: string; amount0Max: bigint; amount1Max: bigint };
    // pool 9: token0 = USDC, token1 = WHBAR
    expect([getAddress(a.recipient), a.amount0Max, a.amount1Max, a.tokenSN]).toEqual([getAddress(ACCOUNT.evmAddress), maxUint128, 0n, 77n]);
    expect([b.recipient, b.amount0Max, b.amount1Max]).toEqual([zeroAddress, 0n, maxUint128]);
    expect(getAddress(calls[2]!.args![1] as string)).toBe(getAddress(ACCOUNT.evmAddress));
  });

  it("close: decrease (with slippage mins) + collect pair + unwrap + optional burn", () => {
    const pos = position(ctx.pool, 76020, 76560, 16_913_275_311n);
    const withBurn = inner(buildClose(ctx, pos));
    expect(withBurn.map((c) => c.functionName)).toEqual(["decreaseLiquidity", "collect", "collect", "unwrapWHBAR", "burn"]);
    const d = withBurn[0]!.args![0] as { liquidity: bigint; amount0Min: bigint; amount1Min: bigint };
    expect(d.liquidity).toBe(16_913_275_311n);
    expect(d.amount0Min <= pos.amount0 && d.amount1Min <= pos.amount1).toBe(true);
    expect(inner(buildClose(ctx, pos, { burn: false })).map((c) => c.functionName)).not.toContain("burn");
    expect(inner(buildClose(ctx, { ...pos, liquidity: 0n })).map((c) => c.functionName)[0]).toBe("collect");
  });

  it("swap: HBAR in via value + refundETH; HBAR out via router + unwrapWHBAR", () => {
    const hbarIn = buildSwap(ctx, { hbarIn: true, amountIn: 50n * 10n ** 8n, minOut: 1n }) as Call;
    expect(hbarIn.valueTinybar).toBe(50n * 10n ** 8n);
    const c1 = inner(hbarIn, swapRouterAbi);
    expect(c1.map((c) => c.functionName)).toEqual(["exactInput", "refundETH"]);
    const p1 = c1[0]!.args![0] as { path: Hex; recipient: string };
    expect(p1.path.toLowerCase()).toBe(("0x" + "0000000000000000000000000000000000163b5a" + "0005dc" + "000000000000000000000000000000000006f89a").toLowerCase());
    expect(getAddress(p1.recipient)).toBe(getAddress(ACCOUNT.evmAddress));
    const tokIn = buildSwap(ctx, { hbarIn: false, amountIn: 2_000_000n, minOut: 5n }) as Call;
    expect(tokIn.valueTinybar).toBe(0n);
    const c2 = inner(tokIn, swapRouterAbi);
    expect(c2.map((c) => c.functionName)).toEqual(["exactInput", "unwrapWHBAR"]);
    expect(getAddress((c2[0]!.args![0] as { recipient: string }).recipient)).toBe(idToLongZero(MAINNET.contracts.swapRouter));
    expect(c2[1]!.args![0]).toBe(5n);
  });

  it("setup plans only what is missing", () => {
    const full = planSetup(ctx, null, { tokenAllowance: 50_000_000n });
    expect(full.steps.map((s) => s.kind)).toEqual(["associate", "approve-ft", "approve-ft", "approve-nft-all"]);
    expect((full.steps[0] as { tokenIds: string[] }).tokenIds).toEqual(["0.0.456858", "0.0.4054027"]);
    const partial = planSetup(
      ctx,
      {
        accountId: ACCOUNT.accountId,
        evmAddress: ACCOUNT.evmAddress,
        hasAlias: true,
        keyType: "ECDSA_SECP256K1",
        hbarTinybar: 0n,
        maxAutoAssociations: -1,
        tokens: new Map([["0.0.456858", 0n]]),
        ftAllowances: new Map([[`0.0.456858->${MAINNET.contracts.positionManager}`, 10n ** 12n]]),
        nftAllowAll: new Set(),
      },
      { tokenAllowance: 50_000_000n },
    );
    expect(partial.steps.map((s) => s.label)).toEqual([
      "associate 0.0.4054027",
      `approve USDC -> ${MAINNET.contracts.swapRouter}`,
      "approve LP NFTs -> position manager (needed only to burn closed positions)",
    ]);
    expect(full.estCostUsd).toBeCloseTo(0.25, 5);
  });

  it("sizeDeposit swaps the excess side toward the range ratio", () => {
    const all = sizeDeposit(ctx, { hbarTinybar: 400n * 10n ** 8n, token: 0n }, 76020, 76560, 10);
    expect(all.swap?.hbarIn).toBe(true);
    expect(all.depositUsd).toBe(10);
    const usdOnly = sizeDeposit(ctx, { hbarTinybar: 0n, token: 20_000_000n }, 76020, 76560, 10);
    expect(usdOnly.swap?.hbarIn).toBe(false);
    expect(usdOnly.swap!.amountIn).toBeGreaterThan(4_000_000n);
    expect(usdOnly.swap!.amountIn).toBeLessThan(6_000_000n);
  });

  it("rebalance projects close -> swap -> open", () => {
    // range below the current tick: price (WHBAR per USDC) went up through it, so it holds only token1 = WHBAR
    const pos = position(ctx.pool, 76020 - 900, 76020 - 300, 16_913_275_311n);
    const plan = planRebalance(ctx, pos, { tickLower: 76020, tickUpper: 76560 }, { hbarTinybar: 0n, token: 0n }, { maxUsd: 10 });
    expect(plan.steps.map((s) => (s as Call).op)).toEqual(["close", "swap", "mint"]);
    expect(plan.projected.inventoryAfterClose.token).toBe(0n);
    expect(plan.projected.inventoryAfterClose.hbarTinybar).toBe(pos.amount1);
    expect((plan.steps[1] as Call).meta.hbarIn).toBe(true);
    expect(BigInt((plan.steps[1] as Call).meta.minOut as string)).toBeGreaterThan(0n);
    expect(plan.estCostUsd).toBeGreaterThan(0.2);
  });
});

describe("result decoding and books", () => {
  const ctx = ctxFor();
  const bc = { agent: "g0-test", net: MAINNET, pool: ctx.pool, hbarUsd: ctx.cost.hbarUsd, at: "2026-12-03T12:00:00.000Z" };
  const live = (step: Step, returnData: Hex, chargedTinybar = 80_000_000n): StepOutcome => ({ step, ok: true, mode: "evm", txRef: "0.0.9999999@1796292000.000000001", chargedTinybar, gasUsed: 950_000n, returnData });
  const mc = (results: Hex[], abi: typeof positionManagerAbi | typeof swapRouterAbi = positionManagerAbi) => encodeFunctionResult({ abi, functionName: "multicall", result: results });

  it("collect -> two revenue rows (external) + gas (network)", () => {
    const step = buildCollect(ctx, 77n) as Call;
    const ret = mc([
      encodeFunctionResult({ abi: positionManagerAbi, functionName: "collect", result: [12_345n, 0n] }),
      encodeFunctionResult({ abi: positionManagerAbi, functionName: "collect", result: [0n, 25_000_000n] }),
      "0x",
    ]);
    const d = decodeStepResult(step, ret);
    expect(d).toEqual({ op: "collect", fees0: 12_345n, fees1: 25_000_000n });
    const rows = entriesForOutcome(bc, live(step, ret), d);
    expect(rows.map((r) => [r.kind, r.category, r.counterpartyClass, r.asset.kind])).toEqual([
      ["cost", "gas", "network", "hbar"],
      ["revenue", "lp-fees", "external", "hts"],
      ["revenue", "lp-fees", "external", "hbar"],
    ]);
    expect(rows[1]!.amount).toBe("12345");
    expect(rows[1]!.usdMicros).toBe("12345"); // USDC at par
    expect(rows[1]!.counterparty).toBe("0.0.3964804");
    expect(rows.every((r) => r.txRef === "0.0.9999999@1796292000.000000001" && r.chain === "hedera:mainnet")).toBe(true);
  });

  it("close -> fees as revenue, principal as internal capital-in", () => {
    const pos = position(ctx.pool, 76020, 76560, 16_913_275_311n);
    const step = buildClose(ctx, pos) as Call;
    const ret = mc([
      encodeFunctionResult({ abi: positionManagerAbi, functionName: "decreaseLiquidity", result: [4_000_000n, 120n * 10n ** 8n] }),
      encodeFunctionResult({ abi: positionManagerAbi, functionName: "collect", result: [4_010_000n, 0n] }),
      encodeFunctionResult({ abi: positionManagerAbi, functionName: "collect", result: [0n, 120n * 10n ** 8n + 7_000_000n] }),
      "0x",
      "0x",
    ]);
    const d = decodeStepResult(step, ret);
    expect(d).toEqual({ op: "close", principal0: 4_000_000n, principal1: 120n * 10n ** 8n, fees0: 10_000n, fees1: 7_000_000n });
    const rows = entriesForOutcome(bc, live(step, ret), d);
    const rev = rows.filter((r) => r.kind === "revenue");
    const cap = rows.filter((r) => r.kind === "capital-in");
    expect(rev.map((r) => r.amount)).toEqual(["10000", "7000000"]);
    expect(cap.every((r) => r.counterpartyClass === "internal" && r.category === "lp-withdraw")).toBe(true);
  });

  it("mint -> mint fee (vendor) + principal out (internal), never revenue", () => {
    const step = buildOpen(ctx, { tickLower: 76020, tickUpper: 76560, amount0Desired: 5_000_000n, amount1Desired: 100n * 10n ** 8n }) as Call;
    const ret = mc([encodeFunctionResult({ abi: positionManagerAbi, functionName: "mint", result: [123n, 16_913_275_311n, 4_990_000n, 99n * 10n ** 8n] }), "0x"]);
    const d = decodeStepResult(step, ret);
    expect(d).toMatchObject({ op: "mint", serial: 123n });
    const rows = entriesForOutcome(bc, live(step, ret, 60_000_000n), d);
    expect(rows.map((r) => r.category)).toEqual(["gas", "lp-mint-fee", "lp-deposit", "lp-deposit"]);
    expect(rows.find((r) => r.category === "lp-mint-fee")!.counterpartyClass).toBe("vendor");
    expect(rows.some((r) => r.kind === "revenue")).toBe(false);
  });

  it("swap -> cost row for fee + impact vs mid", () => {
    const step = buildSwap(ctx, { hbarIn: true, amountIn: 100n * 10n ** 8n, minOut: 1n }) as Call;
    // fair value of 100 HBAR at the fixture price is ~4.866 USDC; pretend we got 4.85
    const ret = mc([encodeFunctionResult({ abi: swapRouterAbi, functionName: "exactInput", result: 4_850_000n }), "0x"], swapRouterAbi);
    const d = decodeStepResult(step, ret);
    const rows = entriesForOutcome(bc, live(step, ret, 30_000_000n), d);
    const c = rows.find((r) => r.category === "swap-cost")!;
    expect(c.counterpartyClass).toBe("external");
    expect(Number(c.usdMicros)).toBeGreaterThan(10_000);
    expect(Number(c.usdMicros)).toBeLessThan(25_000);
  });

  it("usdMicros and mark-to-market (IL is not revenue)", () => {
    expect(usdMicros(1_000_000n, 6, 1)).toBe("1000000");
    expect(usdMicros(100n * 10n ** 8n, 8, 0.0487)).toBe("4870000");
    const pool = ctx.pool;
    const pos = position(pool, 76020, 76560, 16_913_275_311n);
    const atMint = markToMarket(pool, pos, { amount0: pos.amount0, amount1: pos.amount1 }, { hbarTinybar: 0n, token: 0n }, ctx.cost.hbarUsd);
    expect(Math.abs(atMint.impermanentLossUsd)).toBeLessThan(1e-6);
    // price moves up 2% (HBAR per USDC up => HBAR cheaper): position re-marked at the new price
    const moved = pool9(76294 + 198, 3593522214710721796770008404348n * 10099n / 10000n);
    const pos2 = position(moved, 76020, 76560, 16_913_275_311n);
    const m = markToMarket(moved, pos2, { amount0: pos.amount0, amount1: pos.amount1 }, { hbarTinybar: 0n, token: 0n }, 1 / moved.price01);
    expect(m.impermanentLossUsd).toBeLessThan(0);
  });
});
