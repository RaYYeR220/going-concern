/**
 * Read-only integration tests against Hedera MAINNET. No keys, no funds, no transactions:
 * every write path is simulated through the relay (mirror-node EVM) from the address of an
 * existing LP, so the exact calldata this package builds is exercised against live state.
 * Skip with MAKER_SKIP_LIVE=1.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { getAddress, type Address, type PublicClient } from "viem";
import { positionManagerAbi } from "../../src/abi.js";
import { decide } from "../../src/decide.js";
import { DryRunExecutor, decodeStepResult } from "../../src/exec.js";
import { idToLongZero, mirrorGet, readAccountState, type AccountState } from "../../src/hedera.js";
import { deviationBps, readChainlinkHbarUsd, readMarket } from "../../src/market.js";
import { MAINNET } from "../../src/networks.js";
import { buildClose, buildCollect, buildContext, buildOpen, buildSwap, type MakerContext, type Step } from "../../src/plan.js";
import { makeClient, readPool, readPosition, readTwapTick, staticCollect, type PoolSnapshot, type PositionSnapshot } from "../../src/pool.js";
import { quote } from "../../src/quote.js";
import { Maker } from "../../src/agent.js";
import type { MakerGenome } from "@going-concern/core";

const net = MAINNET;
const live = !process.env.MAKER_SKIP_LIVE;
type Call = Extract<Step, { kind: "contract-call" }>;

async function findLivePosition(client: PublicClient, pool: PoolSnapshot): Promise<{ pos: PositionSnapshot; owner: AccountState } | null> {
  const page = await mirrorGet<{ nfts: { serial_number: number; account_id: string; deleted: boolean }[] }>(net, `/api/v1/tokens/${net.contracts.lpNftToken}/nfts?limit=60&order=desc`);
  for (const n of page.nfts) {
    if (n.deleted) continue;
    const p = await client.readContract({ address: idToLongZero(net.contracts.positionManager), abi: positionManagerAbi, functionName: "positions", args: [BigInt(n.serial_number)] }).catch(() => null);
    if (!p || p[2] !== 1500 || getAddress(p[0]) !== getAddress(pool.token0.address) || p[5] === 0n) continue;
    const owner = await readAccountState(net, n.account_id);
    if (!owner || owner.hbarTinybar < 30n * 10n ** 8n || !owner.tokens.has(pool.token0.tokenId)) continue;
    return { pos: await readPosition(net, BigInt(n.serial_number), pool, client), owner };
  }
  return null;
}

describe.skipIf(!live)("mainnet, read-only", () => {
  let client: PublicClient;
  let pool: PoolSnapshot;
  let found: { pos: PositionSnapshot; owner: AccountState } | null;
  let ctx: MakerContext;

  beforeAll(async () => {
    client = makeClient(net);
    pool = await readPool(net, net.defaultPool, client);
    found = await findLivePosition(client, pool);
    if (found) ctx = await buildContext(net, { accountId: found.owner.accountId, evmAddress: found.owner.evmAddress }, { client });
  });

  it("reads the HBAR/USDC V2 pool (id 9) state", () => {
    expect(pool.fee).toBe(1500);
    expect(pool.tickSpacing).toBe(30);
    expect(pool.token0.tokenId).toBe("0.0.456858");
    expect(pool.token1.tokenId).toBe("0.0.1456986");
    expect(pool.liquidity).toBeGreaterThan(0n);
    expect(pool.hbarUsdFromPool!).toBeGreaterThan(0.005);
    expect(pool.hbarUsdFromPool!).toBeLessThan(2);
    expect(pool.observationCardinality).toBeGreaterThan(10);
    console.log(`pool 9: tick ${pool.tick}, ${pool.price01.toFixed(4)} HBAR/USDC, HBAR $${pool.hbarUsdFromPool!.toFixed(5)}, L ${pool.liquidity}, feeProtocol ${pool.feeProtocol} (LP share ${pool.lpFeeShare})`);
  });

  it("reads a 30-minute TWAP from the pool oracle", async () => {
    const twap = await readTwapTick(net, net.defaultPool, 1800, client);
    expect(twap).not.toBeNull();
    expect(Math.abs(twap! - pool.tick)).toBeLessThan(1000);
  });

  it("Chainlink HBAR/USD agrees with the pool", async () => {
    const o = await readChainlinkHbarUsd(net, client);
    const dev = deviationBps(pool.hbarUsdFromPool!, o.priceUsd);
    console.log(`chainlink $${o.priceUsd} (age ${Math.floor(Date.now() / 1000) - o.updatedAt}s) vs pool $${pool.hbarUsdFromPool!.toFixed(6)}: ${dev.toFixed(1)} bps`);
    expect(o.priceUsd).toBeGreaterThan(0.005);
    expect(dev).toBeLessThan(300);
  });

  it("realised vol and volume from the SaucerSwap candle API", async () => {
    const m = await readMarket(net, net.defaultPool, 24);
    console.log(`sigma_h ${(m.vol.sigmaHourly * 100).toFixed(3)}% sigma_d ${(m.vol.sigmaDaily * 100).toFixed(2)}% (${m.vol.samples} returns, ${m.vol.source}), 24h volume $${Math.round(m.volume24hUsd)}`);
    expect(m.vol.source).toBe("saucerswap-candles");
    expect(m.vol.samples).toBeGreaterThan(10);
    expect(m.vol.sigmaHourly).toBeGreaterThan(0);
    expect(m.volume24hUsd).toBeGreaterThan(1000);
  });

  it("local exact quote: 5 USDC -> HBAR and 100 HBAR -> USDC", async () => {
    const q1 = await quote(net, pool, pool.token0.address, 5_000_000n, { client });
    const q2 = await quote(net, pool, pool.token1.address, 100n * 10n ** 8n, { client });
    console.log(`5 USDC -> ${Number(q1.amountOut) / 1e8} HBAR (${q1.costBps.toFixed(1)} bps); 100 HBAR -> ${Number(q2.amountOut) / 1e6} USDC (${q2.costBps.toFixed(1)} bps)`);
    for (const q of [q1, q2]) {
      expect(q.partial).toBe(false);
      expect(q.costBps).toBeGreaterThan(14); // >= the 15 bps fee (minus float noise)
      expect(q.costBps).toBeLessThan(60);
    }
  });

  it("finds a live LP position in pool 9 and its fee math matches a simulated collect", async () => {
    expect(found).not.toBeNull();
    const { pos, owner } = found!;
    const sim = await staticCollect(net, pool, pos.serial, owner.evmAddress, client);
    console.log(`LP #${pos.serial} owner ${owner.accountId}: [${pos.tickLower}, ${pos.tickUpper}) L=${pos.liquidity} uncollected ${pos.uncollected0}/${pos.uncollected1}, simulated ${sim?.amount0}/${sim?.amount1}`);
    expect(sim).not.toBeNull();
    // same block unless a swap lands in between: allow a tiny drift
    const close = (a: bigint, b: bigint) => a === b || Number(a > b ? a - b : b - a) / Number(a > b ? a : b) < 0.01;
    expect(close(pos.uncollected0, sim!.amount0)).toBe(true);
    expect(close(pos.uncollected1, sim!.amount1)).toBe(true);
  });

  it("dry-run collect (token side to owner, WHBAR side unwrapped) succeeds from the owner", async () => {
    const { pos, owner } = found!;
    const step = buildCollect(ctx, pos.serial) as Call;
    const o = await new DryRunExecutor(net, owner.evmAddress as Address, client).execute(step);
    console.log(`collect sim: ok=${o.ok} gas=${o.gasEstimate} ${o.error ?? ""}`);
    expect(o.ok).toBe(true);
    const d = decodeStepResult(step, o.returnData!);
    expect(d.op).toBe("collect");
    expect(o.gasEstimate!).toBeGreaterThan(300_000n);
    expect(o.gasEstimate!).toBeLessThan(step.gasLimit);
  });

  it("dry-run close (decrease + collect pair + unwrap, no burn: owner has no NFT allowance) returns the principal", async () => {
    const { pos, owner } = found!;
    const step = buildClose(ctx, pos, { burn: false, slippageBps: 100 }) as Call;
    const o = await new DryRunExecutor(net, owner.evmAddress as Address, client).execute(step);
    console.log(`close sim: ok=${o.ok} gas=${o.gasEstimate} ${o.error ?? ""}`);
    expect(o.ok).toBe(true);
    const d = decodeStepResult(step, o.returnData!);
    if (d.op !== "close") throw new Error("bad decode");
    expect(d.principal0 + d.principal1).toBeGreaterThan(0n);
    const near = (a: bigint, b: bigint) => (a === b ? true : Number(a > b ? a - b : b - a) <= Math.max(2, Number(b) * 0.01));
    expect(near(d.principal0, pos.amount0)).toBe(true);
    expect(near(d.principal1, pos.amount1)).toBe(true);
    expect(o.gasEstimate!).toBeLessThan(step.gasLimit);
  });

  it("dry-run HBAR -> USDC swap through the router matches the local quote", async () => {
    const { owner } = found!;
    const amountIn = 10n * 10n ** 8n;
    const q = await quote(net, ctx.pool, ctx.pool.token1.address, amountIn, { client });
    const step = buildSwap(ctx, { hbarIn: true, amountIn, minOut: (q.amountOut * 995n) / 1000n }) as Call;
    const o = await new DryRunExecutor(net, owner.evmAddress as Address, client).execute(step);
    console.log(`swap sim: ok=${o.ok} gas=${o.gasEstimate} ${o.error ?? ""}`);
    expect(o.ok).toBe(true);
    const d = decodeStepResult(step, o.returnData!);
    if (d.op !== "swap") throw new Error("bad decode");
    // identical unless the pool moved between the two reads
    expect(Number(d.amountOut > q.amountOut ? d.amountOut - q.amountOut : q.amountOut - d.amountOut)).toBeLessThanOrEqual(Number(q.amountOut) * 0.002);
    console.log(`router simulated ${d.amountOut} vs local quote ${q.amountOut}`);
  });

  it("dry-run single-sided HBAR mint passes the pool + HBAR-wrap + mint-fee path", async () => {
    const { owner } = found!;
    const lower = Math.floor(ctx.pool.tick / 30) * 30 - 1200;
    const step = buildOpen(ctx, { tickLower: lower, tickUpper: lower + 600, amount0Desired: 0n, amount1Desired: 20n * 10n ** 8n }) as Call;
    const o = await new DryRunExecutor(net, owner.evmAddress as Address, client).execute(step);
    console.log(`mint sim: ok=${o.ok} ${o.error ?? ""} ${o.note ?? ""}`);
    // The mirror-node simulator cannot reproduce the HTS NFT serial and stops at INVALID_NFT_ID,
    // after pool.mint has pulled the wrapped HBAR and the mint fee. Any earlier failure is a real bug.
    expect(o.ok || /INVALID_NFT_ID/.test(o.error ?? "")).toBe(true);
  });

  it("dry-run mint without the mint-fee headroom fails the way the docs do not tell you", async () => {
    const { owner } = found!;
    const lower = Math.floor(ctx.pool.tick / 30) * 30 - 1200;
    const step = buildOpen(ctx, { tickLower: lower, tickUpper: lower + 600, amount0Desired: 0n, amount1Desired: 20n * 10n ** 8n }) as Call;
    const starved = { ...step, valueTinybar: 20n * 10n ** 8n }; // no mint fee
    const o = await new DryRunExecutor(net, owner.evmAddress as Address, client).execute(starved);
    expect(o.ok).toBe(false);
    expect(o.error).toMatch(/TOKEN_NOT_ASSOCIATED_TO_ACCOUNT|SPENDER_DOES_NOT_HAVE_ALLOWANCE|INSUFFICIENT/);
  });

  it("Maker.readState + decide for an unfunded agent produces a guarded record", async () => {
    const maker = await Maker.create({ network: "mainnet", agent: "g0-dry", account: { accountId: "0.0.1", evmAddress: "0x0000000000000000000000000000000000000001" } });
    const genome: MakerGenome = { species: "maker", widthBps: 600, rebalanceTriggerFrac: 0.2, volLookbackHours: 24, volMultiplier: 1.5, deployFrac: 0.9 };
    const s = await maker.readState(genome);
    s.inventory = { hbarTinybar: 400n * 10n ** 8n, token: 6_000_000n }; // pretend-funded: the decision path only
    s.position = null;
    const r = await decide(s, genome);
    console.log(JSON.stringify({ final: r.final, guardrails: r.guardrails.map((g) => `${g.name}:${g.ok}`), econ: r.econ, scan: r.widthScan }, null, 0));
    expect(["open", "hold"]).toContain(r.final.action);
    expect(r.inputs.oracle).not.toBeNull();
    expect(r.guardrails.find((g) => g.name === "oracle-deviation")).toBeDefined();
    const plan = maker.planFor(r, s);
    if (r.final.action === "open") expect(plan.steps.at(-1)!.kind).toBe("contract-call");
  });
}, 180_000);
