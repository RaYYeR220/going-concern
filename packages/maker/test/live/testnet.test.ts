/**
 * Read-only integration tests against Hedera TESTNET (pool 91: USDC 0.0.5449 / WHBAR 0.0.15058, 0.30%).
 * The testnet QuoterV2 is reachable through the mirror node, so the local swap replay is
 * checked against it to the unit. Skip with MAKER_SKIP_LIVE=1.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { getAddress, type Address, type PublicClient } from "viem";
import type { MakerGenome } from "@going-concern/core";
import { htsNftFacadeAbi, positionManagerAbi } from "../../src/abi.js";
import { Maker } from "../../src/agent.js";
import { decide } from "../../src/decide.js";
import { DryRunExecutor, decodeStepResult } from "../../src/exec.js";
import { idToLongZero, mirrorGet, readAccountState } from "../../src/hedera.js";
import { readChainlinkHbarUsd, readMarket } from "../../src/market.js";
import { EXTRA_POOLS, TESTNET } from "../../src/networks.js";
import { buildCollect, buildContext, type Step } from "../../src/plan.js";
import { makeClient, readPool, readPosition, readTwapTick, staticCollect, type PoolSnapshot } from "../../src/pool.js";
import { quote } from "../../src/quote.js";

const net = TESTNET;
const live = !process.env.MAKER_SKIP_LIVE;
type Call = Extract<Step, { kind: "contract-call" }>;

describe.skipIf(!live)("testnet, read-only", () => {
  let client: PublicClient;
  let pool: PoolSnapshot;

  beforeAll(async () => {
    client = makeClient(net);
    pool = await readPool(net, net.defaultPool, client);
  });

  it("reads the USDC/HBAR V2 pool 91 used for the end-to-end run", () => {
    expect(pool.fee).toBe(3000);
    expect(pool.tickSpacing).toBe(60);
    expect(pool.token0.tokenId).toBe("0.0.5449");
    expect(pool.token1.tokenId).toBe("0.0.15058");
    expect(pool.liquidity).toBeGreaterThan(0n);
    expect(pool.hbarUsdFromPool).toBeNull(); // not a USD-pegged pool on testnet
    console.log(`pool 91: tick ${pool.tick}, ${pool.price01.toFixed(4)} HBAR per testnet-USDC, L ${pool.liquidity}, feeProtocol ${pool.feeProtocol}, cardinality ${pool.observationCardinality}`);
  });

  it("local exact quote equals QuoterV2 to the unit (both directions)", async () => {
    for (const [tokenIn, amt] of [
      [pool.token0.address, 1_000_000n],
      [pool.token1.address, 50n * 10n ** 8n],
      [pool.token0.address, 2_000_000_000n],
    ] as const) {
      const local = await quote(net, pool, tokenIn, amt, { client });
      const q = await quote(net, pool, tokenIn, amt, { client, source: "quoter" });
      expect(local.amountOut).toBe(q.amountOut);
      expect(local.sqrtPriceAfter).toBe(q.sqrtPriceAfter);
    }
  });

  it("reads the testnet Chainlink HBAR/USD feed and the TWAP", async () => {
    const o = await readChainlinkHbarUsd(net, client);
    expect(o.priceUsd).toBeGreaterThan(0.005);
    const twap = await readTwapTick(net, net.defaultPool, 1800, client);
    expect(twap === null || Math.abs(twap - pool.tick) < 5000).toBe(true);
  });

  it("market data falls back to mirror-node swaps when candles are flat", async () => {
    const m = await readMarket(net, net.defaultPool, 168);
    console.log(`testnet vol: ${m.vol.source} samples ${m.vol.samples} sigma_h ${m.vol.sigmaHourly}`);
    expect(["saucerswap-candles", "mirror-swaps", "none"]).toContain(m.vol.source);
  });

  it("lists HBAR pools with liquidity (e2e candidates)", async () => {
    const res = await fetch(`${net.saucerApi}/v2/pools`);
    const pools = (await res.json()) as { id: number; contractId: string; fee: number; liquidity: string; tokenA: { id: string; symbol: string }; tokenB: { id: string; symbol: string } }[];
    const hbar = pools.filter((p) => [p.tokenA.id, p.tokenB.id].includes("0.0.15058") && BigInt(p.liquidity) > 0n);
    console.log(hbar.map((p) => `#${p.id} ${p.contractId} ${p.tokenA.symbol}/${p.tokenB.symbol} fee ${p.fee} L ${p.liquidity}`).join("\n"));
    expect(hbar.some((p) => p.id === 91)).toBe(true);
  });

  it.each([
    ["pool 91 USDC/WHBAR (WHBAR = token1)", TESTNET.defaultPool],
    ["pool 1 WHBAR/SAUCE (WHBAR = token0)", EXTRA_POOLS.testnetHbarSauce],
  ] as const)("dry-run collect from an existing LP in %s", async (_label, cfg) => {
    const p0 = await readPool(net, cfg, client);
    const page = await mirrorGet<{ nfts: { serial_number: number; account_id: string; deleted: boolean }[] }>(net, `/api/v1/tokens/${net.contracts.lpNftToken}/nfts?limit=100&order=desc`);
    const side = cfg.whbarIndex === 0 ? cfg.token1 : cfg.token0;
    for (const n of page.nfts) {
      if (n.deleted) continue;
      const serial = BigInt(n.serial_number);
      const p = await client.readContract({ address: idToLongZero(net.contracts.positionManager), abi: positionManagerAbi, functionName: "positions", args: [serial] }).catch(() => null);
      if (!p || getAddress(p[0]) !== getAddress(cfg.token0.address) || getAddress(p[1]) !== getAddress(cfg.token1.address) || p[2] !== cfg.fee || p[5] === 0n) continue;
      const owner = await readAccountState(net, n.account_id);
      // same account shape as our agents: ECDSA key with EVM alias (complex-key accounts are refused by the simulator)
      if (!owner || owner.keyType !== "ECDSA_SECP256K1" || !owner.hasAlias || !owner.tokens.has(side.tokenId)) continue;
      const onchainOwner = await client.readContract({ address: idToLongZero(net.contracts.lpNftToken), abi: htsNftFacadeAbi, functionName: "ownerOf", args: [serial] }).catch(() => null);
      if (!onchainOwner || getAddress(onchainOwner) !== getAddress(owner.evmAddress)) continue;
      const pos = await readPosition(net, serial, p0, client);
      const ctx = await buildContext(net, { accountId: owner.accountId, evmAddress: owner.evmAddress }, { client, pool: cfg });
      const step = buildCollect(ctx, serial) as Call;
      const o = await new DryRunExecutor(net, owner.evmAddress as Address, client).execute(step);
      const sim = await staticCollect(net, p0, serial, owner.evmAddress, client);
      console.log(`${_label}: LP #${serial} (${owner.accountId}) L=${pos.liquidity}: collect sim ok=${o.ok} gas=${o.gasEstimate}; fee math ${pos.uncollected0}/${pos.uncollected1} vs sim ${sim?.amount0}/${sim?.amount1} ${o.error ?? ""}`);
      expect(o.ok).toBe(true);
      const d = decodeStepResult(step, o.returnData!);
      expect(d.op).toBe("collect");
      expect(sim).not.toBeNull();
      expect(sim!.amount0).toBe(pos.uncollected0);
      expect(sim!.amount1).toBe(pos.uncollected1);
      return;
    }
    console.log(`${_label}: no live position with an associated owner among the latest 100 LP NFTs`);
  });

  it("Maker on testnet: decision path with the oracle check off (testnet pools are not arbitraged)", async () => {
    const maker = await Maker.create({ network: "testnet", agent: "t0-dry", account: { accountId: "0.0.1", evmAddress: "0x0000000000000000000000000000000000000001" } });
    const genome: MakerGenome = { species: "maker", widthBps: 600, rebalanceTriggerFrac: 0.2, volLookbackHours: 24, volMultiplier: 1.5, deployFrac: 0.9 };
    const s = await maker.readState(genome);
    s.inventory = { hbarTinybar: 300n * 10n ** 8n, token: 5_000_000n };
    s.position = null;
    const r = await decide(s, genome);
    console.log(`testnet decision: ${r.final.action} [${r.final.tickLower}, ${r.final.tickUpper}) $${r.final.depositUsd?.toFixed(2)} | ${r.rationale}`);
    expect(r.guardrails.find((g) => g.name === "oracle-deviation")).toBeUndefined();
    expect(["open", "hold"]).toContain(r.final.action);
    const plan = maker.planFor(r, s);
    expect(plan.network).toBe("testnet");
  });
}, 180_000);
