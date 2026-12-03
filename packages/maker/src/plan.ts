/**
 * Write paths as explicit, inspectable plans. Each step is either a native Hedera transaction
 * (token association, allowance) or one contract call with exact calldata, HBAR value and gas.
 * Executors (exec.ts) turn steps into EVM transactions (viem + relay) or HAPI transactions
 * (@hiero-ledger/sdk); the dry-run executor simulates them for free.
 *
 * HBAR handling (verified against the periphery source and live calls):
 *  - mint/increase: pay the WHBAR side in native HBAR via msg.value; the manager wraps exactly what
 *    the pool pulls. msg.value must also cover the factory mint fee (US$0.05 in HBAR) or the
 *    manager falls back to pulling WHBAR from the account and the call reverts
 *    (TOKEN_NOT_ASSOCIATED_TO_ACCOUNT). refundETH returns the rest.
 *  - collect/close: the manager is associated with WHBAR but NOT with USDC, so the non-HBAR side is
 *    collected straight to the account and the WHBAR side to the manager (recipient 0x0), then
 *    unwrapWHBAR pays native HBAR out. The account never holds WHBAR and never grants a WHBAR
 *    allowance (SaucerSwap's WHBAR advisory).
 *  - swaps: HBAR in via msg.value + refundETH; HBAR out via recipient=router + unwrapWHBAR.
 */
import { encodeFunctionData, encodePacked, maxUint128, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { positionManagerAbi, swapRouterAbi } from "./abi.js";
import { GAS_LIMIT, GAS_USED, NATIVE_FEE_USD, gasUsd, opCostUsd, tokenUsdPrices, type CostModel } from "./economics.js";
import { getExchangeRate, idToLongZero, tinycentsToTinybars, weibarToTinybar, type AccountState, type ExchangeRate } from "./hedera.js";
import { getAmountsForLiquidity, getLiquidityForAmounts, getSqrtRatioAtTick } from "./math/core.js";
import { makeClient, readMintFeeTinycents, readPool, type PoolSnapshot, type PositionSnapshot } from "./pool.js";
import type { NetworkConfig, PoolConfig } from "./networks.js";

export interface AgentAccount {
  accountId: string; // 0.0.x
  evmAddress: Address; // the ECDSA alias; must be the account's EVM address to sign through the relay
}

export type StepOp = "mint" | "increase" | "collect" | "close" | "swap";

export type Step =
  | { kind: "associate"; label: string; tokenIds: string[]; estUsd: number }
  | { kind: "approve-ft"; label: string; tokenId: string; spender: string; amount: bigint; estUsd: number }
  | { kind: "approve-nft-all"; label: string; tokenId: string; spender: string; estUsd: number }
  | {
      kind: "contract-call";
      label: string;
      op: StepOp;
      contractId: string;
      to: Address;
      data: Hex;
      valueTinybar: bigint;
      gasLimit: bigint;
      expectedGas: bigint;
      estUsd: number;
      meta: Record<string, string | number | boolean>;
    };

export interface Plan {
  network: NetworkConfig["network"];
  account: AgentAccount;
  steps: Step[];
  estCostUsd: number;
  warnings: string[];
}

export interface MakerContext {
  net: NetworkConfig;
  poolConfig: PoolConfig;
  pool: PoolSnapshot;
  account: AgentAccount;
  cost: CostModel;
  rate: ExchangeRate;
  /** factory mint fee converted to tinybar (+1, as LiquidityManagement does) */
  mintFeeTinybar: bigint;
  now: number;
  client: PublicClient;
}

export async function buildContext(
  net: NetworkConfig,
  account: AgentAccount,
  opts: { pool?: PoolConfig; hbarUsd?: number; client?: PublicClient } = {},
): Promise<MakerContext> {
  const client = opts.client ?? makeClient(net);
  const poolConfig = opts.pool ?? net.defaultPool;
  const [pool, rate, mintFeeTinycents, gasPriceWei] = await Promise.all([
    readPool(net, poolConfig, client),
    getExchangeRate(net),
    readMintFeeTinycents(net, client),
    client.getGasPrice(),
  ]);
  const hbarUsd = opts.hbarUsd ?? pool.hbarUsdFromPool ?? rate.hbarUsd;
  return {
    net,
    poolConfig,
    pool,
    account,
    rate,
    mintFeeTinybar: tinycentsToTinybars(mintFeeTinycents, rate) + 1n,
    cost: {
      gasPriceTinybar: Number(weibarToTinybar(gasPriceWei)),
      hbarUsd,
      mintFeeUsd: Number(mintFeeTinycents) / 1e10, // tinycents -> USD
    },
    now: Math.floor(Date.now() / 1000),
    client,
  };
}

const npmAddr = (ctx: MakerContext) => idToLongZero(ctx.net.contracts.positionManager);
const routerAddr = (ctx: MakerContext) => idToLongZero(ctx.net.contracts.swapRouter);
/** the pool's non-HBAR token */
export const sideToken = (pool: PoolSnapshot) => (pool.whbarIndex === 1 ? pool.token0 : pool.token1);

function sumPlan(net: NetworkConfig, account: AgentAccount, steps: Step[], warnings: string[] = []): Plan {
  return { network: net.network, account, steps, estCostUsd: steps.reduce((s, x) => s + x.estUsd, 0), warnings };
}

// ---------------------------------------------------------------- setup

export interface SetupOptions {
  /** allowance granted to the position manager and router for the non-HBAR token (smallest units) */
  tokenAllowance: bigint;
}

/**
 * One-time account setup. Only missing pieces are planned when `state` is given.
 * Required: association with the non-HBAR token and the LP NFT collection (an account created by
 * an EVM-alias transfer may have auto-association slots, but explicit association is deterministic).
 * WHBAR association is NOT required with the collect pattern used here.
 */
export function planSetup(ctx: MakerContext, state: AccountState | null, opts: SetupOptions): Plan {
  const { net } = ctx;
  const token = sideToken(ctx.pool);
  const steps: Step[] = [];
  const warnings: string[] = [];
  if (state && !state.hasAlias)
    warnings.push(`account ${state.accountId} has no EVM alias (${state.evmAddress}); EVM-path signing will hit a different account. Use the HAPI executor or recreate with an alias.`);
  if (state && state.keyType && state.keyType !== "ECDSA_SECP256K1") warnings.push(`account key is ${state.keyType}; the EVM path needs ECDSA_SECP256K1`);
  const need = [token.tokenId, net.contracts.lpNftToken].filter((t) => !state?.tokens.has(t));
  if (need.length) steps.push({ kind: "associate", label: `associate ${need.join(", ")}`, tokenIds: need, estUsd: need.length * NATIVE_FEE_USD.tokenAssociatePerToken });
  for (const spender of [net.contracts.positionManager, net.contracts.swapRouter]) {
    const have = state?.ftAllowances.get(`${token.tokenId}->${spender}`) ?? 0n;
    if (have < opts.tokenAllowance)
      steps.push({ kind: "approve-ft", label: `approve ${token.symbol} -> ${spender}`, tokenId: token.tokenId, spender, amount: opts.tokenAllowance, estUsd: NATIVE_FEE_USD.approveAllowance });
  }
  if (!state?.nftAllowAll.has(`${net.contracts.lpNftToken}->${net.contracts.positionManager}`))
    steps.push({
      kind: "approve-nft-all",
      label: `approve LP NFTs -> position manager (needed only to burn closed positions)`,
      tokenId: net.contracts.lpNftToken,
      spender: net.contracts.positionManager,
      estUsd: NATIVE_FEE_USD.approveAllowance,
    });
  return sumPlan(net, ctx.account, steps, warnings);
}

// ---------------------------------------------------------------- slippage helpers

const SCALE = 1_000_000_000_000n;
function scaleSqrt(sqrtP: bigint, factor: number): bigint {
  return (sqrtP * BigInt(Math.round(Math.sqrt(factor) * Number(SCALE)))) / SCALE;
}

/** Minimum amounts for mint that tolerate a price move of +-slippageBps (Uniswap SDK approach). */
export function mintMinAmounts(pool: PoolSnapshot, tickLower: number, tickUpper: number, amount0Desired: bigint, amount1Desired: bigint, slippageBps: number) {
  const a = getSqrtRatioAtTick(tickLower);
  const b = getSqrtRatioAtTick(tickUpper);
  let min0: bigint | null = null;
  let min1: bigint | null = null;
  for (const f of [1 - slippageBps / 1e4, 1, 1 + slippageBps / 1e4]) {
    const s = scaleSqrt(pool.sqrtPriceX96, f);
    const L = getLiquidityForAmounts(s, a, b, amount0Desired, amount1Desired);
    const amt = getAmountsForLiquidity(s, a, b, L, true);
    min0 = min0 === null || amt.amount0 < min0 ? amt.amount0 : min0;
    min1 = min1 === null || amt.amount1 < min1 ? amt.amount1 : min1;
  }
  return { amount0Min: min0 ?? 0n, amount1Min: min1 ?? 0n };
}

/** Minimum amounts for decreaseLiquidity(L) under a +-slippageBps price move. */
export function burnMinAmounts(pool: PoolSnapshot, tickLower: number, tickUpper: number, liquidity: bigint, slippageBps: number) {
  const a = getSqrtRatioAtTick(tickLower);
  const b = getSqrtRatioAtTick(tickUpper);
  let min0: bigint | null = null;
  let min1: bigint | null = null;
  for (const f of [1 - slippageBps / 1e4, 1, 1 + slippageBps / 1e4]) {
    const amt = getAmountsForLiquidity(scaleSqrt(pool.sqrtPriceX96, f), a, b, liquidity, false);
    min0 = min0 === null || amt.amount0 < min0 ? amt.amount0 : min0;
    min1 = min1 === null || amt.amount1 < min1 ? amt.amount1 : min1;
  }
  return { amount0Min: min0 ?? 0n, amount1Min: min1 ?? 0n };
}

// ---------------------------------------------------------------- open

export interface OpenArgs {
  tickLower: number;
  tickUpper: number;
  amount0Desired: bigint;
  amount1Desired: bigint;
  slippageBps?: number;
  deadlineSec?: number;
}

export function buildOpen(ctx: MakerContext, args: OpenArgs): Step {
  const { pool } = ctx;
  const slippageBps = args.slippageBps ?? 50;
  if (args.tickLower >= args.tickUpper) throw new Error("tickLower must be < tickUpper");
  if (args.tickLower % pool.tickSpacing || args.tickUpper % pool.tickSpacing) throw new Error(`ticks must be multiples of ${pool.tickSpacing}`);
  const { amount0Min, amount1Min } = mintMinAmounts(pool, args.tickLower, args.tickUpper, args.amount0Desired, args.amount1Desired, slippageBps);
  const hbarDesired = pool.whbarIndex === 0 ? args.amount0Desired : args.amount1Desired;
  // fee + 10% headroom for exchange-rate drift; refundETH returns everything unused
  const valueTinybar = hbarDesired + ctx.mintFeeTinybar + ctx.mintFeeTinybar / 10n;
  const mint = encodeFunctionData({
    abi: positionManagerAbi,
    functionName: "mint",
    args: [
      {
        token0: pool.token0.address,
        token1: pool.token1.address,
        fee: pool.fee,
        tickLower: args.tickLower,
        tickUpper: args.tickUpper,
        amount0Desired: args.amount0Desired,
        amount1Desired: args.amount1Desired,
        amount0Min,
        amount1Min,
        recipient: ctx.account.evmAddress,
        deadline: BigInt(ctx.now + (args.deadlineSec ?? 300)),
      },
    ],
  });
  const data = encodeFunctionData({ abi: positionManagerAbi, functionName: "multicall", args: [[mint, encodeFunctionData({ abi: positionManagerAbi, functionName: "refundETH" })]] });
  return {
    kind: "contract-call",
    label: `mint [${args.tickLower}, ${args.tickUpper}) ${args.amount0Desired} ${pool.token0.symbol} + ${args.amount1Desired} ${pool.token1.symbol}`,
    op: "mint",
    contractId: ctx.net.contracts.positionManager,
    to: npmAddr(ctx),
    data,
    valueTinybar,
    gasLimit: GAS_LIMIT.mint,
    expectedGas: GAS_USED.mint,
    estUsd: gasUsd(GAS_USED.mint, ctx.cost) + ctx.cost.mintFeeUsd,
    meta: {
      tickLower: args.tickLower,
      tickUpper: args.tickUpper,
      amount0Desired: args.amount0Desired.toString(),
      amount1Desired: args.amount1Desired.toString(),
      amount0Min: amount0Min.toString(),
      amount1Min: amount1Min.toString(),
      mintFeeTinybar: ctx.mintFeeTinybar.toString(),
    },
  };
}

export function openPosition(ctx: MakerContext, args: OpenArgs): Plan {
  return sumPlan(ctx.net, ctx.account, [buildOpen(ctx, args)]);
}

// ---------------------------------------------------------------- collect / close

function collectCalls(ctx: MakerContext, serial: bigint): Hex[] {
  const me = ctx.account.evmAddress;
  const w = ctx.pool.whbarIndex;
  const tokenSide = {
    tokenSN: serial,
    recipient: me,
    amount0Max: w === 0 ? 0n : maxUint128,
    amount1Max: w === 1 ? 0n : maxUint128,
  };
  const hbarSide = {
    tokenSN: serial,
    recipient: zeroAddress, // = the manager itself, which is associated with WHBAR
    amount0Max: w === 0 ? maxUint128 : 0n,
    amount1Max: w === 1 ? maxUint128 : 0n,
  };
  return [
    encodeFunctionData({ abi: positionManagerAbi, functionName: "collect", args: [tokenSide] }),
    encodeFunctionData({ abi: positionManagerAbi, functionName: "collect", args: [hbarSide] }),
    encodeFunctionData({ abi: positionManagerAbi, functionName: "unwrapWHBAR", args: [0n, me] }),
  ];
}

export function buildCollect(ctx: MakerContext, serial: bigint): Step {
  const data = encodeFunctionData({ abi: positionManagerAbi, functionName: "multicall", args: [collectCalls(ctx, serial)] });
  return {
    kind: "contract-call",
    label: `collect fees of LP #${serial}`,
    op: "collect",
    contractId: ctx.net.contracts.positionManager,
    to: npmAddr(ctx),
    data,
    valueTinybar: 0n,
    gasLimit: GAS_LIMIT.collect,
    expectedGas: GAS_USED.collect,
    estUsd: gasUsd(GAS_USED.collect, ctx.cost),
    meta: { serial: serial.toString() },
  };
}

export function collectFees(ctx: MakerContext, serial: bigint): Plan {
  return sumPlan(ctx.net, ctx.account, [buildCollect(ctx, serial)]);
}

export interface CloseArgs {
  slippageBps?: number;
  burn?: boolean;
  deadlineSec?: number;
}

export function buildClose(ctx: MakerContext, position: Pick<PositionSnapshot, "serial" | "liquidity" | "tickLower" | "tickUpper">, args: CloseArgs = {}): Step {
  const burn = args.burn ?? true;
  const calls: Hex[] = [];
  let mins = { amount0Min: 0n, amount1Min: 0n };
  if (position.liquidity > 0n) {
    mins = burnMinAmounts(ctx.pool, position.tickLower, position.tickUpper, position.liquidity, args.slippageBps ?? 50);
    calls.push(
      encodeFunctionData({
        abi: positionManagerAbi,
        functionName: "decreaseLiquidity",
        args: [{ tokenSN: position.serial, liquidity: position.liquidity, amount0Min: mins.amount0Min, amount1Min: mins.amount1Min, deadline: BigInt(ctx.now + (args.deadlineSec ?? 300)) }],
      }),
    );
  }
  calls.push(...collectCalls(ctx, position.serial));
  if (burn) calls.push(encodeFunctionData({ abi: positionManagerAbi, functionName: "burn", args: [position.serial] }));
  const data = encodeFunctionData({ abi: positionManagerAbi, functionName: "multicall", args: [calls] });
  return {
    kind: "contract-call",
    label: `close LP #${position.serial}${burn ? " and burn" : ""}`,
    op: "close",
    contractId: ctx.net.contracts.positionManager,
    to: npmAddr(ctx),
    data,
    valueTinybar: 0n,
    gasLimit: GAS_LIMIT.close,
    expectedGas: GAS_USED.close,
    estUsd: gasUsd(GAS_USED.close, ctx.cost),
    meta: {
      serial: position.serial.toString(),
      liquidity: position.liquidity.toString(),
      amount0Min: mins.amount0Min.toString(),
      amount1Min: mins.amount1Min.toString(),
      burn,
      hasDecrease: position.liquidity > 0n,
    },
  };
}

export function closePosition(ctx: MakerContext, position: Pick<PositionSnapshot, "serial" | "liquidity" | "tickLower" | "tickUpper">, args: CloseArgs = {}): Plan {
  return sumPlan(ctx.net, ctx.account, [buildClose(ctx, position, args)]);
}

// ---------------------------------------------------------------- swap

export interface SwapArgs {
  hbarIn: boolean; // true: HBAR -> token, false: token -> HBAR
  amountIn: bigint;
  minOut: bigint;
  deadlineSec?: number;
}

export function buildSwap(ctx: MakerContext, args: SwapArgs): Step {
  const { pool } = ctx;
  const whbar = pool.whbarIndex === 0 ? pool.token0 : pool.token1;
  const token = sideToken(pool);
  const deadline = BigInt(ctx.now + (args.deadlineSec ?? 300));
  let calls: Hex[];
  if (args.hbarIn) {
    const path = encodePacked(["address", "uint24", "address"], [whbar.address, pool.fee, token.address]);
    calls = [
      encodeFunctionData({ abi: swapRouterAbi, functionName: "exactInput", args: [{ path, recipient: ctx.account.evmAddress, deadline, amountIn: args.amountIn, amountOutMinimum: args.minOut }] }),
      encodeFunctionData({ abi: swapRouterAbi, functionName: "refundETH" }),
    ];
  } else {
    const path = encodePacked(["address", "uint24", "address"], [token.address, pool.fee, whbar.address]);
    calls = [
      encodeFunctionData({ abi: swapRouterAbi, functionName: "exactInput", args: [{ path, recipient: routerAddr(ctx), deadline, amountIn: args.amountIn, amountOutMinimum: args.minOut }] }),
      encodeFunctionData({ abi: swapRouterAbi, functionName: "unwrapWHBAR", args: [args.minOut, ctx.account.evmAddress] }),
    ];
  }
  const gas = args.hbarIn ? GAS_USED.swapHbarIn : GAS_USED.swapTokenIn;
  return {
    kind: "contract-call",
    label: args.hbarIn ? `swap ${args.amountIn} tinybar HBAR -> ${token.symbol}` : `swap ${args.amountIn} ${token.symbol} -> HBAR`,
    op: "swap",
    contractId: ctx.net.contracts.swapRouter,
    to: routerAddr(ctx),
    data: encodeFunctionData({ abi: swapRouterAbi, functionName: "multicall", args: [calls] }),
    valueTinybar: args.hbarIn ? args.amountIn : 0n,
    gasLimit: args.hbarIn ? GAS_LIMIT.swapHbarIn : GAS_LIMIT.swapTokenIn,
    expectedGas: gas,
    estUsd: gasUsd(gas, ctx.cost),
    meta: { hbarIn: args.hbarIn, amountIn: args.amountIn.toString(), minOut: args.minOut.toString() },
  };
}

/** minOut at mid price, less the pool fee and `slippageBps`. Re-quote right before a live swap. */
export function withMinOut(ctx: MakerContext, swap: SwapArgs, slippageBps: number): SwapArgs {
  const s0 = Number(ctx.pool.sqrtPriceX96) / 2 ** 96;
  const pRaw = s0 * s0; // raw token1 per raw token0
  const zeroForOne = (ctx.pool.whbarIndex === 0) === swap.hbarIn;
  const mid = zeroForOne ? Number(swap.amountIn) * pRaw : Number(swap.amountIn) / pRaw;
  return { ...swap, minOut: BigInt(Math.floor(mid * (1 - ctx.pool.fee / 1e6) * (1 - slippageBps / 1e4))) };
}

// ---------------------------------------------------------------- inventory sizing

export interface Inventory {
  /** spendable HBAR in tinybar (already net of the gas reserve) */
  hbarTinybar: bigint;
  /** non-HBAR pool token, smallest units */
  token: bigint;
}

/**
 * Split an inventory into the deposit for a range at the current price, and the swap needed to
 * get there. The swap is sized at mid price; the leftover after fee/impact stays as inventory.
 */
export function sizeDeposit(ctx: MakerContext, inv: Inventory, tickLower: number, tickUpper: number, maxUsd: number) {
  const { pool } = ctx;
  const hbarUsd = ctx.cost.hbarUsd;
  const [p0, p1] = tokenUsdPrices(pool, hbarUsd);
  const amt0 = pool.whbarIndex === 0 ? inv.hbarTinybar : inv.token;
  const amt1 = pool.whbarIndex === 1 ? inv.hbarTinybar : inv.token;
  const have0Usd = (Number(amt0) / 10 ** pool.token0.decimals) * p0;
  const have1Usd = (Number(amt1) / 10 ** pool.token1.decimals) * p1;
  const totalUsd = Math.min(have0Usd + have1Usd, maxUsd);
  // value ratio of the range at the current price
  const probe = getAmountsForLiquidity(pool.sqrtPriceX96, getSqrtRatioAtTick(tickLower), getSqrtRatioAtTick(tickUpper), 10n ** 18n, true);
  const v0 = (Number(probe.amount0) / 10 ** pool.token0.decimals) * p0;
  const v1 = (Number(probe.amount1) / 10 ** pool.token1.decimals) * p1;
  const r0 = v0 + v1 > 0 ? v0 / (v0 + v1) : 0.5;
  const want0Usd = totalUsd * r0;
  const want1Usd = totalUsd - want0Usd;
  let swap: SwapArgs | null = null;
  const toUnits = (usd: number, dec: number, p: number) => BigInt(Math.floor((usd / p) * 10 ** dec));
  if (have0Usd > want0Usd + 0.01 && have1Usd < want1Usd) {
    const usd = Math.min(have0Usd - want0Usd, want1Usd - have1Usd);
    swap = { hbarIn: pool.whbarIndex === 0, amountIn: toUnits(usd, pool.token0.decimals, p0), minOut: 0n };
  } else if (have1Usd > want1Usd + 0.01 && have0Usd < want0Usd) {
    const usd = Math.min(have1Usd - want1Usd, want0Usd - have0Usd);
    swap = { hbarIn: pool.whbarIndex === 1, amountIn: toUnits(usd, pool.token1.decimals, p1), minOut: 0n };
  }
  return {
    amount0Desired: toUnits(want0Usd, pool.token0.decimals, p0),
    amount1Desired: toUnits(want1Usd, pool.token1.decimals, p1),
    swap,
    depositUsd: totalUsd,
  };
}

/** Projected rebalance: close the current position, re-balance inventory with one swap, mint the new range. */
export function planRebalance(
  ctx: MakerContext,
  position: PositionSnapshot,
  next: { tickLower: number; tickUpper: number },
  inv: Inventory,
  opts: { maxUsd: number; slippageBps?: number; swapSlippageBps?: number; burn?: boolean },
): Plan & { projected: { inventoryAfterClose: Inventory; deposit: ReturnType<typeof sizeDeposit> } } {
  const close = buildClose(ctx, position, { slippageBps: opts.slippageBps, burn: opts.burn });
  const w = ctx.pool.whbarIndex;
  const afterClose: Inventory = {
    hbarTinybar: inv.hbarTinybar + (w === 0 ? position.amount0 + position.uncollected0 : position.amount1 + position.uncollected1),
    token: inv.token + (w === 0 ? position.amount1 + position.uncollected1 : position.amount0 + position.uncollected0),
  };
  const deposit = sizeDeposit(ctx, afterClose, next.tickLower, next.tickUpper, opts.maxUsd);
  const steps: Step[] = [close];
  if (deposit.swap && deposit.swap.amountIn > 0n) steps.push(buildSwap(ctx, withMinOut(ctx, deposit.swap, opts.swapSlippageBps ?? 100)));
  steps.push(buildOpen(ctx, { ...next, amount0Desired: deposit.amount0Desired, amount1Desired: deposit.amount1Desired, slippageBps: opts.slippageBps }));
  const plan = sumPlan(ctx.net, ctx.account, steps);
  return { ...plan, projected: { inventoryAfterClose: afterClose, deposit } };
}

export function rebalanceCostUsd(ctx: MakerContext): number {
  return opCostUsd(ctx.cost).rebalance;
}
