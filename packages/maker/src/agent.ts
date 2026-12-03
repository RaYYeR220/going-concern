/**
 * High-level maker: read state -> decide -> plan -> execute -> settle -> book.
 * Default executor is the free dry-run simulator; pass an EvmExecutor or HieroExecutor to go live.
 */
import type { MakerGenome, BookEntry } from "@going-concern/core";
import type { Address, PublicClient } from "viem";
import { entriesForOutcome, type BookContext } from "./books.js";
import { decide, DEFAULT_GUARDRAILS, type DecideOptions, type DecisionRecord, type MakerState } from "./decide.js";
import { DryRunExecutor, decodeStepResult, settle, type Decoded, type Executor, type StepOutcome } from "./exec.js";
import { readAccountState, type AccountState } from "./hedera.js";
import { readChainlinkHbarUsd, readMarket, type OracleReading } from "./market.js";
import { networkConfig, type HederaNetwork, type NetworkConfig, type PoolConfig } from "./networks.js";
import {
  buildClose,
  buildCollect,
  buildContext,
  buildOpen,
  buildSwap,
  planRebalance,
  planSetup,
  sideToken,
  sizeDeposit,
  type AgentAccount,
  type Inventory,
  type MakerContext,
  type OpenArgs,
  type Plan,
  type Step,
  withMinOut,
} from "./plan.js";
import { listPositionSerials, makeClient, readPool, readPosition, readTwapTick, type PoolSnapshot, type PositionSnapshot } from "./pool.js";
import { quote, type Quote } from "./quote.js";
import { positionManagerAbi } from "./abi.js";
import { idToLongZero } from "./hedera.js";

export interface ActionResult {
  outcomes: StepOutcome[];
  decoded: (Decoded | null)[];
  entries: BookEntry[];
}

export interface MakerOptions {
  network: HederaNetwork;
  agent: string; // ENS label
  account: AgentAccount;
  pool?: PoolConfig;
  executor?: Executor;
}

export class Maker {
  readonly net: NetworkConfig;
  readonly executor: Executor;
  readonly client: PublicClient;
  private constructor(
    readonly opts: MakerOptions,
    public ctx: MakerContext,
  ) {
    this.net = ctx.net;
    this.client = ctx.client;
    this.executor = opts.executor ?? new DryRunExecutor(ctx.net, opts.account.evmAddress, ctx.client);
  }

  static async create(opts: MakerOptions): Promise<Maker> {
    const net = networkConfig(opts.network);
    const ctx = await buildContext(net, opts.account, { pool: opts.pool });
    return new Maker(opts, ctx);
  }

  /** Refresh pool, gas price, exchange rate and mint fee. */
  async refresh(hbarUsd?: number): Promise<MakerContext> {
    this.ctx = await buildContext(this.net, this.opts.account, { pool: this.ctx.poolConfig, client: this.client, hbarUsd });
    return this.ctx;
  }

  readPool(): Promise<PoolSnapshot> {
    return readPool(this.net, this.ctx.poolConfig, this.client);
  }

  quote(tokenIn: Address, amountIn: bigint, source: "local" | "quoter" = "local"): Promise<Quote> {
    return quote(this.net, this.ctx.pool, tokenIn, amountIn, { client: this.client, source });
  }

  accountState(): Promise<AccountState | null> {
    return readAccountState(this.net, this.opts.account.accountId);
  }

  /** LP positions this account holds in the configured pool. */
  async positions(): Promise<PositionSnapshot[]> {
    const serials = await listPositionSerials(this.net, this.opts.account.accountId).catch(() => []);
    const pool = this.ctx.pool;
    const out: PositionSnapshot[] = [];
    for (const s of serials) {
      const p = await this.client.readContract({ address: idToLongZero(this.net.contracts.positionManager), abi: positionManagerAbi, functionName: "positions", args: [s] }).catch(() => null);
      if (!p || p[0].toLowerCase() !== pool.token0.address.toLowerCase() || p[1].toLowerCase() !== pool.token1.address.toLowerCase() || p[2] !== pool.fee) continue;
      out.push(await readPosition(this.net, s, pool, this.client));
    }
    return out;
  }

  async planSetup(tokenAllowance: bigint): Promise<Plan> {
    return planSetup(this.ctx, await this.accountState(), { tokenAllowance });
  }

  /** Execute steps in order, settle each on the mirror node, decode results and book them. Stops at the first failure. */
  async run(steps: Step[], books?: Omit<BookContext, "net" | "pool">): Promise<ActionResult> {
    const outcomes: StepOutcome[] = [];
    const decoded: (Decoded | null)[] = [];
    const entries: BookEntry[] = [];
    for (const step of steps) {
      let o = await this.executor.execute(step);
      if (this.executor.live) o = await settle(this.net, o);
      outcomes.push(o);
      const d = o.ok && o.returnData && step.kind === "contract-call" && this.executor.live ? safeDecode(step, o.returnData) : null;
      decoded.push(d);
      if (this.executor.live)
        entries.push(...entriesForOutcome({ agent: this.opts.agent, net: this.net, pool: this.ctx.pool, hbarUsd: books?.hbarUsd ?? this.ctx.cost.hbarUsd, at: books?.at }, o, d));
      if (!o.ok) break;
    }
    return { outcomes, decoded, entries };
  }

  openPosition(args: OpenArgs) {
    return this.run([buildOpen(this.ctx, args)]);
  }

  collectFees(serial: bigint) {
    return this.run([buildCollect(this.ctx, serial)]);
  }

  async closePosition(serial: bigint, opts: { burn?: boolean; slippageBps?: number } = {}) {
    const pos = await readPosition(this.net, serial, this.ctx.pool, this.client);
    return this.run([buildClose(this.ctx, pos, opts)]);
  }

  /**
   * Close -> swap to the new range's ratio -> mint. Live executors re-read balances between
   * steps; the dry-run executor simulates the projected plan.
   */
  async rebalance(serial: bigint, next: { tickLower: number; tickUpper: number }, opts: { maxUsd: number; gasReserveHbar?: number; slippageBps?: number }): Promise<ActionResult & { plan: Plan }> {
    const pos = await readPosition(this.net, serial, this.ctx.pool, this.client);
    const inv = await this.inventory(opts.gasReserveHbar ?? DEFAULT_GUARDRAILS[this.net.network].gasReserveHbar);
    const plan = planRebalance(this.ctx, pos, next, inv, { maxUsd: opts.maxUsd, slippageBps: opts.slippageBps });
    if (!this.executor.live) return { ...(await this.run(plan.steps)), plan };
    const all: ActionResult = { outcomes: [], decoded: [], entries: [] };
    const merge = (r: ActionResult) => {
      all.outcomes.push(...r.outcomes);
      all.decoded.push(...r.decoded);
      all.entries.push(...r.entries);
      return r.outcomes.every((o) => o.ok);
    };
    if (!merge(await this.run([plan.steps[0]!]))) return { ...all, plan };
    await this.refresh();
    const inv2 = await this.inventory(opts.gasReserveHbar ?? DEFAULT_GUARDRAILS[this.net.network].gasReserveHbar);
    const dep = sizeDeposit(this.ctx, inv2, next.tickLower, next.tickUpper, opts.maxUsd);
    if (dep.swap && dep.swap.amountIn > 0n) {
      const q = await this.quote(dep.swap.hbarIn === (this.ctx.pool.whbarIndex === 0) ? this.ctx.pool.token0.address : this.ctx.pool.token1.address, dep.swap.amountIn);
      const minOut = (q.amountOut * BigInt(1e4 - (opts.slippageBps ?? 50))) / 10_000n;
      if (!merge(await this.run([buildSwap(this.ctx, { ...dep.swap, minOut })]))) return { ...all, plan };
      await this.refresh();
    }
    const inv3 = await this.inventory(opts.gasReserveHbar ?? DEFAULT_GUARDRAILS[this.net.network].gasReserveHbar);
    const dep2 = sizeDeposit(this.ctx, inv3, next.tickLower, next.tickUpper, opts.maxUsd);
    const amount0Desired = min(dep2.amount0Desired, this.ctx.pool.whbarIndex === 0 ? inv3.hbarTinybar : inv3.token);
    const amount1Desired = min(dep2.amount1Desired, this.ctx.pool.whbarIndex === 1 ? inv3.hbarTinybar : inv3.token);
    merge(await this.run([buildOpen(this.ctx, { ...next, amount0Desired, amount1Desired, slippageBps: opts.slippageBps })]));
    return { ...all, plan };
  }

  /** Spendable wallet inventory (HBAR net of the gas reserve, mint fee and its headroom). */
  async inventory(gasReserveHbar: number): Promise<Inventory> {
    const st = await this.accountState();
    if (!st) return { hbarTinybar: 0n, token: 0n };
    const reserve = BigInt(Math.ceil(gasReserveHbar * 1e8)) + (this.ctx.mintFeeTinybar * 11n) / 10n;
    return { hbarTinybar: st.hbarTinybar > reserve ? st.hbarTinybar - reserve : 0n, token: st.tokens.get(sideToken(this.ctx.pool).tokenId) ?? 0n };
  }

  /** Assemble the decision inputs from live sources. `history` comes from the agent's own books. */
  async readState(genome: MakerGenome, history: MakerState["history"] = { lastRebalanceAt: null, lastCollectAt: null, gasSpentUsd24h: 0 }): Promise<MakerState> {
    await this.refresh();
    const [twapTick, oracle, market, acct, positions] = await Promise.all([
      readTwapTick(this.net, this.ctx.poolConfig, 1800, this.client),
      readChainlinkHbarUsd(this.net, this.client).catch((): OracleReading | null => null),
      readMarket(this.net, this.ctx.poolConfig, genome.volLookbackHours),
      this.accountState(),
      this.positions(),
    ]);
    const hbarUsd = this.net.oracleTracksPool && oracle ? oracle.priceUsd : (this.ctx.pool.hbarUsdFromPool ?? oracle?.priceUsd ?? this.ctx.rate.hbarUsd);
    this.ctx.cost.hbarUsd = hbarUsd;
    // prefer the live position with liquidity; fall back to an emptied one so it gets burned
    const position = positions.find((p) => p.liquidity > 0n) ?? positions[0] ?? null;
    return {
      agent: this.opts.agent,
      network: this.net.network,
      now: Math.floor(Date.now() / 1000),
      pool: this.ctx.pool,
      twapTick,
      oracle,
      market,
      position,
      inventory: { hbarTinybar: acct?.hbarTinybar ?? 0n, token: acct?.tokens.get(sideToken(this.ctx.pool).tokenId) ?? 0n },
      history,
      cost: this.ctx.cost,
      hbarUsd,
    };
  }

  decide(state: MakerState, genome: MakerGenome, opts?: DecideOptions): Promise<DecisionRecord> {
    return decide(state, genome, opts);
  }

  /** Map a decision to concrete steps (projected amounts for multi-step actions). */
  planFor(record: DecisionRecord, state: MakerState, gasReserveHbar = DEFAULT_GUARDRAILS[this.net.network].gasReserveHbar): Plan {
    const empty: Plan = { network: this.net.network, account: this.opts.account, steps: [], estCostUsd: 0, warnings: [] };
    const f = record.final;
    const reserve = BigInt(Math.ceil(gasReserveHbar * 1e8)) + (this.ctx.mintFeeTinybar * 11n) / 10n;
    const inv: Inventory = { hbarTinybar: state.inventory.hbarTinybar > reserve ? state.inventory.hbarTinybar - reserve : 0n, token: state.inventory.token };
    switch (f.action) {
      case "hold":
        return empty;
      case "collect":
        return { ...empty, steps: [buildCollect(this.ctx, state.position!.serial)], estCostUsd: f.estCostUsd };
      case "close":
        return { ...empty, steps: [buildClose(this.ctx, state.position!)], estCostUsd: f.estCostUsd };
      case "rebalance":
        return planRebalance(this.ctx, state.position!, { tickLower: f.tickLower!, tickUpper: f.tickUpper! }, inv, { maxUsd: f.depositUsd ?? 0 });
      case "open": {
        const dep = sizeDeposit(this.ctx, inv, f.tickLower!, f.tickUpper!, f.depositUsd ?? 0);
        const steps: Step[] = [];
        if (dep.swap && dep.swap.amountIn > 0n) steps.push(buildSwap(this.ctx, withMinOut(this.ctx, dep.swap, 100)));
        steps.push(buildOpen(this.ctx, { tickLower: f.tickLower!, tickUpper: f.tickUpper!, amount0Desired: dep.amount0Desired, amount1Desired: dep.amount1Desired }));
        return { ...empty, steps, estCostUsd: steps.reduce((s, x) => s + x.estUsd, 0), warnings: dep.swap ? ["swap minOut must be re-quoted right before execution"] : [] };
      }
    }
  }
}

function min(a: bigint, b: bigint) {
  return a < b ? a : b;
}

function safeDecode(step: Extract<Step, { kind: "contract-call" }>, data: `0x${string}`): Decoded | null {
  try {
    return decodeStepResult(step, data);
  } catch {
    return null;
  }
}

export { makeClient };
