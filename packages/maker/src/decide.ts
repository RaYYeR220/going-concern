/**
 * Decision layer: a deterministic proposal (range width from realised vol and the genome),
 * an optional caller-supplied LLM advisor clamped to genome-derived bounds, and guardrails that
 * can only make the final action safer. Every call returns a structured record for HCS.
 */
import type { MakerGenome } from "@going-concern/core";
import { amountsUsd, estimateEconomics, opCostUsd, type CostModel, type EconEstimate } from "./economics.js";
import { rangeAround, rangeWidthBps } from "./math/price.js";
import type { MarketSnapshot, OracleReading } from "./market.js";
import type { PoolSnapshot, PositionSnapshot } from "./pool.js";
import type { HederaNetwork } from "./networks.js";

export type MakerAction = "open" | "hold" | "rebalance" | "collect" | "close";

export interface MakerGuardrails {
  /** cap on USD deployed into the position */
  maxPositionUsd: number;
  /** rolling 24h gas budget, USD (gas + mint fees) */
  maxGasUsdPerDay: number;
  minRebalanceIntervalSec: number;
  /** refuse price-sensitive actions if pool HBAR/USD deviates from Chainlink by more than this */
  maxOracleDeviationBps: number;
  /** Chainlink HBAR/USD heartbeat is 24h */
  maxOracleAgeSec: number;
  /** refuse price-sensitive actions if spot deviates from the 30-min TWAP by more than this */
  maxTwapDeviationBps: number;
  /** if true, a missing/unusable oracle blocks price-sensitive actions */
  requireOracle: boolean;
  /** collect only when uncollected fees >= multiple * collect gas */
  minFeesToCollectMultiple: number;
  /** rebalance only if expected fees until the next exit >= edge * rebalance cost */
  minRebalanceEdge: number;
  /** HBAR kept liquid for gas, never deployed */
  gasReserveHbar: number;
  /** smallest deposit worth a mint (gas + mint fee are fixed costs) */
  minDepositUsd: number;
}

export const DEFAULT_GUARDRAILS: Record<HederaNetwork, MakerGuardrails> = {
  mainnet: {
    maxPositionUsd: 10,
    maxGasUsdPerDay: 1.0,
    minRebalanceIntervalSec: 3600,
    maxOracleDeviationBps: 150,
    maxOracleAgeSec: 26 * 3600,
    maxTwapDeviationBps: 150,
    requireOracle: true,
    minFeesToCollectMultiple: 3,
    minRebalanceEdge: 1,
    gasReserveHbar: 5,
    minDepositUsd: 2,
  },
  testnet: {
    maxPositionUsd: 10,
    maxGasUsdPerDay: 2.0,
    minRebalanceIntervalSec: 600,
    maxOracleDeviationBps: 150,
    maxOracleAgeSec: 26 * 3600,
    maxTwapDeviationBps: 300,
    requireOracle: false, // testnet pools are not arbitraged against Chainlink
    minFeesToCollectMultiple: 0,
    minRebalanceEdge: 0,
    gasReserveHbar: 20,
    minDepositUsd: 0.5,
  },
};

export interface MakerState {
  agent: string;
  network: HederaNetwork;
  now: number;
  pool: PoolSnapshot;
  /** 30-min TWAP tick from the pool oracle, null if unavailable */
  twapTick: number | null;
  oracle: OracleReading | null;
  market: MarketSnapshot;
  position: PositionSnapshot | null;
  /** wallet balances outside the position */
  inventory: { hbarTinybar: bigint; token: bigint };
  history: { lastRebalanceAt: number | null; lastCollectAt: number | null; gasSpentUsd24h: number };
  cost: CostModel;
  /** HBAR/USD used for valuation (oracle on mainnet, else pool or exchange rate) */
  hbarUsd: number;
}

export interface DecideOptions {
  guardrails?: Partial<MakerGuardrails>;
  /** hours the range should survive at 1 sigma (defaults to the 6h epoch) */
  horizonHours?: number;
  llmAdvice?: LlmAdvice;
  /** max ms to wait for advice before falling back to the proposal */
  adviceTimeoutMs?: number;
}

export interface WidthBounds {
  minWidthBps: number;
  maxWidthBps: number;
}

/** Advice is clamped to [genome.widthBps / 2, genome.widthBps * 2], and never below two tick spacings. */
export function widthBounds(genome: MakerGenome, tickSpacing: number): WidthBounds {
  const floor = Math.ceil(rangeWidthBps(0, 2 * tickSpacing));
  const minWidthBps = Math.max(floor, Math.round(genome.widthBps / 2));
  const maxWidthBps = Math.max(minWidthBps, Math.min(20_000, Math.round(genome.widthBps * 2)));
  return { minWidthBps, maxWidthBps };
}

export const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));

/** width = 2 * volMultiplier * sigma(horizon), clamped to the genome bounds; genome.widthBps if vol is unknown */
export function proposeWidthBps(genome: MakerGenome, sigmaHourly: number, horizonHours: number, bounds: WidthBounds): number {
  const raw = Number.isFinite(sigmaHourly) && sigmaHourly > 0 ? 2 * genome.volMultiplier * sigmaHourly * Math.sqrt(horizonHours) * 1e4 : genome.widthBps;
  return Math.round(clamp(raw, bounds.minWidthBps, bounds.maxWidthBps));
}

export interface LlmAdviceContext {
  agent: string;
  network: HederaNetwork;
  pool: { poolId: number; pair: string; feeBps: number; tick: number; price01: number; hbarUsdPool: number | null };
  oracle: { hbarUsd: number; ageSec: number } | null;
  market: { sigmaHourly: number; sigmaDaily: number; volume24hUsd: number };
  position: { tickLower: number; tickUpper: number; widthBps: number; inRange: boolean; distanceFromCenter: number; uncollectedUsd: number; valueUsd: number } | null;
  inventoryUsd: number;
  genome: MakerGenome;
  bounds: WidthBounds;
  proposal: { action: MakerAction; widthBps: number; reason: string };
  econ: EconEstimate | null;
  /** net-of-LVR-and-rebalancing estimate at a few widths inside the bounds */
  widthScan: { widthBps: number; netUsdPerDay: number }[];
  allowedActions: ("hold" | "rebalance" | "close")[];
}

export interface LlmAdviceResult {
  widthBps?: number;
  action?: "hold" | "rebalance" | "close";
  rationale: string;
}

export type LlmAdvice = (context: LlmAdviceContext) => Promise<LlmAdviceResult>;

export interface GuardrailCheck {
  name: string;
  ok: boolean;
  /** blocking checks force the final action to hold */
  blocking: boolean;
  detail: string;
}

export interface DecisionRecord {
  v: 1;
  type: "maker-decision";
  agent: string;
  network: HederaNetwork;
  poolId: number;
  at: string;
  inputs: {
    tick: number;
    price01: number;
    hbarUsd: number;
    poolHbarUsd: number | null;
    oracle: { priceUsd: number; ageSec: number; deviationBps: number | null } | null;
    twapTick: number | null;
    twapDeviationBps: number | null;
    sigmaHourly: number;
    sigmaDaily: number;
    volSamples: number;
    volSource: string;
    volume24hUsd: number;
    position: { serial: string; tickLower: number; tickUpper: number; inRange: boolean; distanceFromCenter: number; valueUsd: number; uncollectedUsd: number } | null;
    inventoryUsd: number;
    gasSpentUsd24h: number;
  };
  genome: MakerGenome;
  bounds: WidthBounds;
  proposal: { action: MakerAction; widthBps: number; tickLower?: number; tickUpper?: number; reason: string };
  advice: { requested: boolean; raw?: LlmAdviceResult; applied?: { action?: string; widthBps?: number }; error?: string };
  guardrails: GuardrailCheck[];
  final: { action: MakerAction; widthBps: number; tickLower?: number; tickUpper?: number; depositUsd?: number; estCostUsd: number };
  econ: EconEstimate | null;
  widthScan: { widthBps: number; netUsdPerDay: number }[];
  rationale: string;
}

const PRICE_SENSITIVE: MakerAction[] = ["open", "rebalance", "close"];

function bpsBetweenTicks(a: number, b: number): number {
  return Math.abs(Math.pow(1.0001, a - b) - 1) * 1e4;
}

export function inventoryUsd(state: MakerState): number {
  const p = state.pool;
  const a0 = p.whbarIndex === 0 ? state.inventory.hbarTinybar : state.inventory.token;
  const a1 = p.whbarIndex === 1 ? state.inventory.hbarTinybar : state.inventory.token;
  return amountsUsd(p, a0, a1, state.hbarUsd);
}

function deployableUsd(state: MakerState, genome: MakerGenome, g: MakerGuardrails): number {
  const reserveUsd = g.gasReserveHbar * state.hbarUsd;
  const pos = state.position ? amountsUsd(state.pool, state.position.amount0 + state.position.uncollected0, state.position.amount1 + state.position.uncollected1, state.hbarUsd) : 0;
  const total = Math.max(0, inventoryUsd(state) + pos - reserveUsd);
  return Math.min(g.maxPositionUsd, total * genome.deployFrac);
}

function estCost(action: MakerAction, cost: CostModel): number {
  const ops = opCostUsd(cost);
  switch (action) {
    case "open":
      return ops.open;
    case "rebalance":
      return ops.rebalance;
    case "collect":
      return ops.collect;
    case "close":
      return ops.close;
    case "hold":
      return 0;
  }
}

export async function decide(state: MakerState, genome: MakerGenome, opts: DecideOptions = {}): Promise<DecisionRecord> {
  const g: MakerGuardrails = { ...DEFAULT_GUARDRAILS[state.network], ...opts.guardrails };
  const horizon = opts.horizonHours ?? 6;
  const { pool, position } = state;
  const bounds = widthBounds(genome, pool.tickSpacing);
  const sigmaH = state.market.vol.sigmaHourly;
  const sigmaD = state.market.vol.sigmaDaily;
  const targetWidth = proposeWidthBps(genome, sigmaH, horizon, bounds);
  const ops = opCostUsd(state.cost);

  // ---------------------------------------------------------- inputs
  const oracleAge = state.oracle ? state.now - state.oracle.updatedAt : null;
  const oracleDev = state.oracle && pool.hbarUsdFromPool !== null ? Math.abs(pool.hbarUsdFromPool / state.oracle.priceUsd - 1) * 1e4 : null;
  const twapDev = state.twapTick !== null ? bpsBetweenTicks(pool.tick, state.twapTick) : null;
  let posInfo: DecisionRecord["inputs"]["position"] = null;
  if (position) {
    const center = (position.tickLower + position.tickUpper) / 2;
    const half = (position.tickUpper - position.tickLower) / 2;
    posInfo = {
      serial: position.serial.toString(),
      tickLower: position.tickLower,
      tickUpper: position.tickUpper,
      inRange: position.inRange,
      distanceFromCenter: Math.abs(pool.tick - center) / half,
      valueUsd: amountsUsd(pool, position.amount0, position.amount1, state.hbarUsd),
      uncollectedUsd: amountsUsd(pool, position.uncollected0, position.uncollected1, state.hbarUsd),
    };
  }
  const invUsd = inventoryUsd(state);
  const deployUsd = deployableUsd(state, genome, g);

  // ---------------------------------------------------------- deterministic proposal
  let proposal: DecisionRecord["proposal"];
  let econ: EconEstimate | null = null;
  const econFor = (lo: number, hi: number, capitalUsd: number) =>
    estimateEconomics({ pool, tickLower: lo, tickUpper: hi, capitalUsd, hbarUsd: state.hbarUsd, volume24hUsd: state.market.volume24hUsd, sigmaDaily: sigmaD, cost: state.cost });
  if (!position || position.liquidity === 0n) {
    const r = rangeAround(pool.tick, targetWidth, pool.tickSpacing);
    econ = econFor(r.tickLower, r.tickUpper, Math.max(deployUsd, 0.01));
    if (position && position.liquidity === 0n)
      proposal = { action: "close", widthBps: targetWidth, reason: `LP #${position.serial} is empty: collect leftovers and burn` };
    else if (deployUsd < g.minDepositUsd)
      proposal = { action: "hold", widthBps: targetWidth, reason: `deployable $${deployUsd.toFixed(2)} < min deposit $${g.minDepositUsd}` };
    else proposal = { action: "open", widthBps: targetWidth, ...r, reason: `no position; width ${targetWidth} bps from sigma_h ${(sigmaH * 100).toFixed(3)}% x ${genome.volMultiplier} over ${horizon}h` };
  } else {
    const p = posInfo!;
    const currentWidth = rangeWidthBps(position.tickLower, position.tickUpper);
    const trigger = p.distanceFromCenter > 1 - genome.rebalanceTriggerFrac;
    const widthDrift = Math.abs(Math.log(targetWidth / currentWidth)) > Math.log(2);
    const r = rangeAround(pool.tick, targetWidth, pool.tickSpacing);
    econ = econFor(r.tickLower, r.tickUpper, Math.max(deployUsd, 0.01));
    const expectedFees = econ.feesUsdPerDay * Math.min(econ.expectedInRangeDays, 7);
    if (trigger || widthDrift) {
      const why = trigger ? `price at ${p.distanceFromCenter.toFixed(2)} of half-width (trigger ${(1 - genome.rebalanceTriggerFrac).toFixed(2)})` : `target width ${targetWidth} vs current ${Math.round(currentWidth)} bps`;
      if (expectedFees >= g.minRebalanceEdge * ops.rebalance)
        proposal = { action: "rebalance", widthBps: targetWidth, ...r, reason: `${why}; expected fees $${expectedFees.toFixed(3)} >= ${g.minRebalanceEdge}x rebalance cost $${ops.rebalance.toFixed(3)}` };
      else proposal = { action: "hold", widthBps: targetWidth, reason: `${why}, but expected fees $${expectedFees.toFixed(3)} < ${g.minRebalanceEdge}x rebalance cost $${ops.rebalance.toFixed(3)}` };
    } else if (p.uncollectedUsd > 0 && p.uncollectedUsd >= g.minFeesToCollectMultiple * ops.collect) {
      proposal = { action: "collect", widthBps: Math.round(currentWidth), reason: `uncollected $${p.uncollectedUsd.toFixed(4)} >= ${g.minFeesToCollectMultiple}x collect cost $${ops.collect.toFixed(3)}` };
    } else {
      proposal = { action: "hold", widthBps: Math.round(currentWidth), reason: `in range at ${p.distanceFromCenter.toFixed(2)} of half-width; uncollected $${p.uncollectedUsd.toFixed(4)}` };
    }
  }

  // information for the advisor and the audit trail: which width the cost model itself prefers
  const scanCapital = Math.max(deployUsd, 0.01);
  const widthScan = [0, 0.25, 0.5, 0.75, 1].map((f) => {
    const w = Math.round(Math.exp(Math.log(bounds.minWidthBps) + f * (Math.log(bounds.maxWidthBps) - Math.log(bounds.minWidthBps))));
    const rr = rangeAround(pool.tick, w, pool.tickSpacing);
    return { widthBps: w, netUsdPerDay: Number(econFor(rr.tickLower, rr.tickUpper, scanCapital).netUsdPerDay.toFixed(4)) };
  });

  // ---------------------------------------------------------- optional advice (clamped)
  let action: MakerAction = proposal.action;
  let widthBps = proposal.widthBps;
  const advice: DecisionRecord["advice"] = { requested: !!opts.llmAdvice };
  if (opts.llmAdvice) {
    const allowed: LlmAdviceContext["allowedActions"] = position && position.liquidity > 0n ? ["hold", "rebalance", "close"] : ["hold"];
    const ctx: LlmAdviceContext = {
      agent: state.agent,
      network: state.network,
      pool: { poolId: pool.poolId, pair: `${pool.token0.symbol}/${pool.token1.symbol}`, feeBps: pool.fee / 100, tick: pool.tick, price01: pool.price01, hbarUsdPool: pool.hbarUsdFromPool },
      oracle: state.oracle ? { hbarUsd: state.oracle.priceUsd, ageSec: oracleAge! } : null,
      market: { sigmaHourly: sigmaH, sigmaDaily: sigmaD, volume24hUsd: state.market.volume24hUsd },
      position: posInfo && { tickLower: posInfo.tickLower, tickUpper: posInfo.tickUpper, widthBps: Math.round(rangeWidthBps(posInfo.tickLower, posInfo.tickUpper)), inRange: posInfo.inRange, distanceFromCenter: posInfo.distanceFromCenter, uncollectedUsd: posInfo.uncollectedUsd, valueUsd: posInfo.valueUsd },
      inventoryUsd: invUsd,
      genome,
      bounds,
      proposal: { action: proposal.action, widthBps: proposal.widthBps, reason: proposal.reason },
      econ,
      widthScan,
      allowedActions: allowed,
    };
    try {
      const raw = await withTimeout(opts.llmAdvice(ctx), opts.adviceTimeoutMs ?? 20_000);
      advice.raw = raw;
      const applied: { action?: string; widthBps?: number } = {};
      if (typeof raw.widthBps === "number" && Number.isFinite(raw.widthBps) && (action === "open" || action === "rebalance" || raw.action === "rebalance")) {
        widthBps = Math.round(clamp(raw.widthBps, bounds.minWidthBps, bounds.maxWidthBps));
        applied.widthBps = widthBps;
      }
      // the advisor may veto an open (hold) or pick hold/rebalance/close on a live position;
      // it cannot open or collect, and a hold does not cancel a fee collection
      if (raw.action && allowed.includes(raw.action) && raw.action !== action && !(action === "collect" && raw.action === "hold")) {
        action = raw.action;
        applied.action = raw.action;
      }
      advice.applied = applied;
    } catch (e) {
      advice.error = e instanceof Error ? e.message : String(e);
    }
  }

  // ---------------------------------------------------------- range for the chosen action
  let range: { tickLower: number; tickUpper: number } | undefined;
  if (action === "open" || action === "rebalance") range = rangeAround(pool.tick, widthBps, pool.tickSpacing);
  if (range && (widthBps !== proposal.widthBps || action !== proposal.action)) econ = econFor(range.tickLower, range.tickUpper, Math.max(deployUsd, 0.01));

  // ---------------------------------------------------------- guardrails
  const checks: GuardrailCheck[] = [];
  const priceSensitive = PRICE_SENSITIVE.includes(action);
  const poolHasUsdLeg = pool.hbarUsdFromPool !== null;
  if (g.requireOracle) {
    checks.push({ name: "oracle-present", ok: !!state.oracle, blocking: priceSensitive, detail: state.oracle ? `chainlink ${state.oracle.priceUsd}` : "no oracle reading" });
    if (state.oracle) {
      checks.push({ name: "oracle-fresh", ok: oracleAge! <= g.maxOracleAgeSec, blocking: priceSensitive, detail: `age ${oracleAge}s (max ${g.maxOracleAgeSec}s)` });
      if (poolHasUsdLeg)
        checks.push({ name: "oracle-deviation", ok: oracleDev! <= g.maxOracleDeviationBps, blocking: priceSensitive, detail: `pool ${pool.hbarUsdFromPool!.toFixed(6)} vs chainlink ${state.oracle.priceUsd} = ${oracleDev!.toFixed(1)} bps (max ${g.maxOracleDeviationBps})` });
    }
  }
  if (twapDev !== null) checks.push({ name: "twap-deviation", ok: twapDev <= g.maxTwapDeviationBps, blocking: priceSensitive, detail: `spot tick ${pool.tick} vs 30m TWAP ${state.twapTick} = ${twapDev.toFixed(1)} bps (max ${g.maxTwapDeviationBps})` });
  else if (g.requireOracle) checks.push({ name: "twap-deviation", ok: false, blocking: priceSensitive, detail: "TWAP unavailable" });
  if (action === "rebalance") {
    const since = state.history.lastRebalanceAt === null ? Infinity : state.now - state.history.lastRebalanceAt;
    checks.push({ name: "min-rebalance-interval", ok: since >= g.minRebalanceIntervalSec, blocking: true, detail: `${since === Infinity ? "never" : since + "s"} since last rebalance (min ${g.minRebalanceIntervalSec}s)` });
  }
  const cost = estCost(action, state.cost);
  checks.push({ name: "gas-budget", ok: state.history.gasSpentUsd24h + cost <= g.maxGasUsdPerDay, blocking: action !== "hold", detail: `spent $${state.history.gasSpentUsd24h.toFixed(3)} + est $${cost.toFixed(3)} vs $${g.maxGasUsdPerDay}/day` });
  let depositUsd: number | undefined;
  if (action === "open" || action === "rebalance") {
    depositUsd = deployUsd;
    checks.push({ name: "max-position-usd", ok: true, blocking: false, detail: `deposit capped at $${depositUsd.toFixed(2)} (max $${g.maxPositionUsd}, deployFrac ${genome.deployFrac})` });
    checks.push({ name: "min-deposit", ok: depositUsd >= g.minDepositUsd, blocking: true, detail: `deposit $${depositUsd.toFixed(2)} vs min $${g.minDepositUsd}` });
    const hbarNeeded = BigInt(Math.ceil(g.gasReserveHbar * 1e8));
    const reserveOk = state.inventory.hbarTinybar + (position ? (pool.whbarIndex === 0 ? position.amount0 : position.amount1) : 0n) >= hbarNeeded;
    checks.push({ name: "gas-reserve", ok: reserveOk, blocking: true, detail: `HBAR on hand must cover the ${g.gasReserveHbar} HBAR reserve` });
  }
  const failed = checks.filter((c) => !c.ok && c.blocking);
  const finalAction: MakerAction = failed.length ? "hold" : action;

  const rationaleParts = [proposal.reason];
  if (advice.raw) rationaleParts.push(`advice: ${advice.raw.rationale}${advice.applied && Object.keys(advice.applied).length ? ` (applied ${JSON.stringify(advice.applied)})` : " (not applied)"}`);
  if (advice.error) rationaleParts.push(`advice failed: ${advice.error}`);
  if (failed.length) rationaleParts.push(`refused ${action}: ${failed.map((c) => `${c.name} (${c.detail})`).join("; ")}`);

  return {
    v: 1,
    type: "maker-decision",
    agent: state.agent,
    network: state.network,
    poolId: pool.poolId,
    at: new Date(state.now * 1000).toISOString(),
    inputs: {
      tick: pool.tick,
      price01: pool.price01,
      hbarUsd: state.hbarUsd,
      poolHbarUsd: pool.hbarUsdFromPool,
      oracle: state.oracle ? { priceUsd: state.oracle.priceUsd, ageSec: oracleAge!, deviationBps: oracleDev } : null,
      twapTick: state.twapTick,
      twapDeviationBps: twapDev,
      sigmaHourly: sigmaH,
      sigmaDaily: sigmaD,
      volSamples: state.market.vol.samples,
      volSource: state.market.vol.source,
      volume24hUsd: state.market.volume24hUsd,
      position: posInfo,
      inventoryUsd: invUsd,
      gasSpentUsd24h: state.history.gasSpentUsd24h,
    },
    genome,
    bounds,
    proposal,
    advice,
    guardrails: checks,
    final: {
      action: finalAction,
      widthBps,
      ...(finalAction === "open" || finalAction === "rebalance" ? range : {}),
      ...(finalAction === "open" || finalAction === "rebalance" ? { depositUsd } : {}),
      estCostUsd: estCost(finalAction, state.cost),
    },
    econ,
    widthScan,
    rationale: rationaleParts.join(" | "),
  };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`advice timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/**
 * Compact JSON for an HCS message (<= 1024 bytes fits one chunk; the SDK chunks longer messages).
 * Drops the bulkiest optional fields first if needed.
 */
export function toHcsMessage(r: DecisionRecord, maxBytes = 1024): string {
  const round = (x: number | null, d = 6) => (x === null || !Number.isFinite(x) ? x : Number(x.toPrecision(d)));
  const compact = {
    v: r.v,
    t: "mkr",
    a: r.agent,
    n: r.network,
    p: r.poolId,
    at: r.at,
    in: {
      tick: r.inputs.tick,
      px: round(r.inputs.price01),
      hu: round(r.inputs.hbarUsd),
      or: r.inputs.oracle ? [round(r.inputs.oracle.priceUsd), r.inputs.oracle.ageSec, round(r.inputs.oracle.deviationBps, 3)] : null,
      tw: r.inputs.twapTick,
      sh: round(r.inputs.sigmaHourly, 4),
      v24: Math.round(r.inputs.volume24hUsd),
      pos: r.inputs.position ? [r.inputs.position.serial, r.inputs.position.tickLower, r.inputs.position.tickUpper, round(r.inputs.position.valueUsd, 4), round(r.inputs.position.uncollectedUsd, 3)] : null,
      inv: round(r.inputs.inventoryUsd, 4),
      gas: round(r.inputs.gasSpentUsd24h, 3),
    },
    g: [r.genome.widthBps, r.genome.volMultiplier, r.genome.rebalanceTriggerFrac, r.genome.volLookbackHours, r.genome.deployFrac],
    pr: [r.proposal.action, r.proposal.widthBps],
    ad: r.advice.requested ? { ...(r.advice.applied ?? {}), ...(r.advice.error ? { err: r.advice.error.slice(0, 80) } : {}), why: r.advice.raw?.rationale?.slice(0, 160) } : null,
    gr: r.guardrails.filter((c) => !c.ok).map((c) => c.name),
    f: [r.final.action, r.final.widthBps, r.final.tickLower ?? null, r.final.tickUpper ?? null, round(r.final.depositUsd ?? null, 4)],
    ec: r.econ ? [round(r.econ.feesUsdPerDay, 3), round(r.econ.lvrUsdPerDay, 3), round(r.econ.expectedInRangeDays, 3), round(r.econ.rebalanceCostUsd, 3)] : null,
    why: r.rationale,
  };
  let s = JSON.stringify(compact);
  const enc = (x: string) => new TextEncoder().encode(x).length;
  if (enc(s) > maxBytes) {
    const budget = Math.max(0, compact.why.length - (enc(s) - maxBytes) - 3);
    compact.why = compact.why.slice(0, budget) + "...";
    s = JSON.stringify(compact);
  }
  if (enc(s) > maxBytes && compact.ad) {
    compact.ad = { ...compact.ad, why: undefined };
    s = JSON.stringify(compact);
  }
  return s;
}
