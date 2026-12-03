/**
 * Read-side plumbing: pool state, TWAP, positions and uncollected fees, straight from the
 * contracts through the JSON-RPC relay (eth_call is served by the mirror node, free).
 */
import { createPublicClient, encodeFunctionData, decodeFunctionResult, getAddress, http, maxUint128, zeroAddress, type Address, type PublicClient } from "viem";
import { poolAbi, positionManagerAbi, htsNftFacadeAbi, factoryAbi } from "./abi.js";
import { getAmountsForLiquidity, getFeeGrowthInside, feesOwed, getSqrtRatioAtTick } from "./math/core.js";
import { sqrtPriceX96ToPrice } from "./math/price.js";
import type { TickSource } from "./math/swap.js";
import { idToLongZero, mirrorGet } from "./hedera.js";
import type { NetworkConfig, PoolConfig, TokenMeta } from "./networks.js";

export function makeClient(net: NetworkConfig): PublicClient {
  return createPublicClient({ transport: http(net.rpcUrl, { retryCount: 2, timeout: 25_000 }) }) as PublicClient;
}

export interface PoolSnapshot {
  network: NetworkConfig["network"];
  poolId: number;
  contractId: string;
  address: Address;
  fee: number;
  tickSpacing: number;
  token0: TokenMeta;
  token1: TokenMeta;
  whbarIndex: 0 | 1;
  valuation: PoolConfig["valuation"];
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  feeGrowthGlobal0X128: bigint;
  feeGrowthGlobal1X128: bigint;
  /** packed: low nibble = token0 protocol divisor, high nibble = token1 (0 = off) */
  feeProtocol: number;
  observationCardinality: number;
  /** share of the swap fee that goes to LPs, averaged over both directions */
  lpFeeShare: number;
  /** price of token0 in token1, whole units */
  price01: number;
  /** HBAR in USD implied by the pool (only when the other side is a USD stablecoin) */
  hbarUsdFromPool: number | null;
  readAt: number;
}

export function lpShareFromFeeProtocol(feeProtocol: number): number {
  const p0 = feeProtocol % 16;
  const p1 = feeProtocol >> 4;
  const share = (p: number) => (p === 0 ? 1 : 1 - 1 / p);
  return (share(p0) + share(p1)) / 2;
}

export async function readPool(net: NetworkConfig, pool: PoolConfig = net.defaultPool, client: PublicClient = makeClient(net)): Promise<PoolSnapshot> {
  const address = pool.address;
  const [slot0, liquidity, fee, tickSpacing, token0, token1, fg0, fg1] = await Promise.all([
    client.readContract({ address, abi: poolAbi, functionName: "slot0" }),
    client.readContract({ address, abi: poolAbi, functionName: "liquidity" }),
    client.readContract({ address, abi: poolAbi, functionName: "fee" }),
    client.readContract({ address, abi: poolAbi, functionName: "tickSpacing" }),
    client.readContract({ address, abi: poolAbi, functionName: "token0" }),
    client.readContract({ address, abi: poolAbi, functionName: "token1" }),
    client.readContract({ address, abi: poolAbi, functionName: "feeGrowthGlobal0X128" }),
    client.readContract({ address, abi: poolAbi, functionName: "feeGrowthGlobal1X128" }),
  ]);
  if (getAddress(token0) !== getAddress(pool.token0.address) || getAddress(token1) !== getAddress(pool.token1.address))
    throw new Error(`pool ${pool.contractId} token mismatch: on-chain ${token0}/${token1}`);
  if (fee !== pool.fee || tickSpacing !== pool.tickSpacing)
    throw new Error(`pool ${pool.contractId} fee/spacing mismatch: on-chain ${fee}/${tickSpacing}`);
  const [sqrtPriceX96, tick, , observationCardinality, , feeProtocol] = slot0;
  const price01 = sqrtPriceX96ToPrice(sqrtPriceX96, pool.token0.decimals, pool.token1.decimals);
  let hbarUsdFromPool: number | null = null;
  if (pool.valuation === "usd-par") hbarUsdFromPool = pool.whbarIndex === 1 ? 1 / price01 : price01;
  return {
    network: net.network,
    poolId: pool.poolId,
    contractId: pool.contractId,
    address,
    fee,
    tickSpacing,
    token0: pool.token0,
    token1: pool.token1,
    whbarIndex: pool.whbarIndex,
    valuation: pool.valuation,
    sqrtPriceX96,
    tick,
    liquidity,
    feeGrowthGlobal0X128: fg0,
    feeGrowthGlobal1X128: fg1,
    feeProtocol,
    observationCardinality,
    lpFeeShare: lpShareFromFeeProtocol(feeProtocol),
    price01,
    hbarUsdFromPool,
    readAt: Math.floor(Date.now() / 1000),
  };
}

/** Arithmetic-mean tick over the last `seconds` from the pool oracle; null if the window is unavailable. */
export async function readTwapTick(net: NetworkConfig, pool: PoolConfig = net.defaultPool, seconds = 1800, client: PublicClient = makeClient(net)): Promise<number | null> {
  try {
    const [cum] = await client.readContract({ address: pool.address, abi: poolAbi, functionName: "observe", args: [[seconds, 0]] });
    const delta = cum[1]! - cum[0]!;
    let t = delta / BigInt(seconds);
    if (delta < 0n && delta % BigInt(seconds) !== 0n) t -= 1n; // round toward -inf like OracleLibrary.consult
    return Number(t);
  } catch {
    return null;
  }
}

/** Factory mint fee in tinycents (US$0.05 on both networks as of 2026-12-03). */
export async function readMintFeeTinycents(net: NetworkConfig, client: PublicClient = makeClient(net)): Promise<bigint> {
  return client.readContract({ address: idToLongZero(net.contracts.factory), abi: factoryAbi, functionName: "mintFee" });
}

/** Live, cached tick source backed by pool.tickBitmap / pool.ticks. */
export class LiveTickSource implements TickSource {
  private words = new Map<number, Promise<bigint>>();
  private nets = new Map<number, Promise<bigint>>();
  constructor(
    private client: PublicClient,
    private pool: Address,
  ) {}
  bitmapWord(w: number) {
    let p = this.words.get(w);
    if (!p) {
      p = this.client.readContract({ address: this.pool, abi: poolAbi, functionName: "tickBitmap", args: [w] });
      this.words.set(w, p);
    }
    return p;
  }
  liquidityNet(t: number) {
    let p = this.nets.get(t);
    if (!p) {
      p = this.client.readContract({ address: this.pool, abi: poolAbi, functionName: "ticks", args: [t] }).then((r) => r[1]);
      this.nets.set(t, p);
    }
    return p;
  }
}

export interface PositionSnapshot {
  serial: bigint;
  owner: Address | null;
  token0: Address;
  token1: Address;
  fee: number;
  tickLower: number;
  tickUpper: number;
  liquidity: bigint;
  tokensOwed0: bigint;
  tokensOwed1: bigint;
  /** owed + fees accrued since the last snapshot (what collect() would pay now, excluding principal) */
  uncollected0: bigint;
  uncollected1: bigint;
  /** principal at the current pool price (what decreaseLiquidity(all) would return) */
  amount0: bigint;
  amount1: bigint;
  inRange: boolean;
}

export async function readPosition(
  net: NetworkConfig,
  serial: bigint,
  pool: PoolSnapshot,
  client: PublicClient = makeClient(net),
): Promise<PositionSnapshot> {
  const npm = idToLongZero(net.contracts.positionManager);
  const p = await client.readContract({ address: npm, abi: positionManagerAbi, functionName: "positions", args: [serial] });
  const [token0, token1, fee, tickLower, tickUpper, liquidity, fgIn0Last, fgIn1Last, owed0, owed1] = p;
  const [lower, upper, owner] = await Promise.all([
    client.readContract({ address: pool.address, abi: poolAbi, functionName: "ticks", args: [tickLower] }),
    client.readContract({ address: pool.address, abi: poolAbi, functionName: "ticks", args: [tickUpper] }),
    client
      .readContract({ address: idToLongZero(net.contracts.lpNftToken), abi: htsNftFacadeAbi, functionName: "ownerOf", args: [serial] })
      .catch(() => null),
  ]);
  const in0 = getFeeGrowthInside(pool.tick, tickLower, tickUpper, lower[2], upper[2], pool.feeGrowthGlobal0X128);
  const in1 = getFeeGrowthInside(pool.tick, tickLower, tickUpper, lower[3], upper[3], pool.feeGrowthGlobal1X128);
  const amounts = getAmountsForLiquidity(pool.sqrtPriceX96, getSqrtRatioAtTick(tickLower), getSqrtRatioAtTick(tickUpper), liquidity, false);
  return {
    serial,
    owner: owner ? getAddress(owner) : null,
    token0,
    token1,
    fee,
    tickLower,
    tickUpper,
    liquidity,
    tokensOwed0: owed0,
    tokensOwed1: owed1,
    uncollected0: owed0 + feesOwed(liquidity, in0, fgIn0Last),
    uncollected1: owed1 + feesOwed(liquidity, in1, fgIn1Last),
    amount0: amounts.amount0,
    amount1: amounts.amount1,
    inRange: pool.tick >= tickLower && pool.tick < tickUpper,
  };
}

/**
 * Exact fees via a simulated collect from the owner's address (the classic static-call trick).
 * Free: served by the mirror node's EVM simulation. Uses the same two-collect pattern as the write
 * path (token side to the owner, WHBAR side to the manager) so it works for owners that are not
 * associated with WHBAR. Returns null if the simulation is refused.
 */
export async function staticCollect(
  net: NetworkConfig,
  pool: Pick<PoolSnapshot, "whbarIndex">,
  serial: bigint,
  owner: Address,
  client: PublicClient = makeClient(net),
): Promise<{ amount0: bigint; amount1: bigint } | null> {
  const npm = idToLongZero(net.contracts.positionManager);
  const w = pool.whbarIndex;
  const leg = (toOwner: boolean) =>
    encodeFunctionData({
      abi: positionManagerAbi,
      functionName: "collect",
      args: [
        {
          tokenSN: serial,
          recipient: toOwner ? owner : zeroAddress,
          amount0Max: (w === 0) !== toOwner ? maxUint128 : 0n,
          amount1Max: (w === 1) !== toOwner ? maxUint128 : 0n,
        },
      ],
    });
  const data = encodeFunctionData({ abi: positionManagerAbi, functionName: "multicall", args: [[leg(true), leg(false)]] });
  try {
    const r = await client.call({ account: owner, to: npm, data });
    if (!r.data) return null;
    const [a, b] = decodeFunctionResult({ abi: positionManagerAbi, functionName: "multicall", data: r.data });
    const x = decodeFunctionResult({ abi: positionManagerAbi, functionName: "collect", data: a! });
    const y = decodeFunctionResult({ abi: positionManagerAbi, functionName: "collect", data: b! });
    return { amount0: x[0] + y[0], amount1: x[1] + y[1] };
  } catch {
    return null;
  }
}

/** LP NFT serials held by an account (mirror node). */
export async function listPositionSerials(net: NetworkConfig, accountId: string): Promise<bigint[]> {
  const out: bigint[] = [];
  let next: string | null = `/api/v1/accounts/${accountId}/nfts?token.id=${net.contracts.lpNftToken}&limit=100`;
  while (next) {
    const page: { nfts: { serial_number: number; deleted: boolean }[]; links: { next: string | null } } = await mirrorGet(net, next);
    for (const n of page.nfts) if (!n.deleted) out.push(BigInt(n.serial_number));
    next = page.links.next;
  }
  return out;
}
