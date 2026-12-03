/**
 * Swap quotes. Primary path is a local, exact replay of the pool's swap loop over live tick
 * data (works on both networks). QuoterV2 is used when reachable (testnet) and as a cross-check.
 */
import { decodeFunctionResult, encodeFunctionData, getAddress, type Address, type PublicClient } from "viem";
import { quoterV2Abi } from "./abi.js";
import { idToLongZero } from "./hedera.js";
import { simulateExactInput, type SwapResult } from "./math/swap.js";
import { LiveTickSource, makeClient, type PoolSnapshot } from "./pool.js";
import type { NetworkConfig } from "./networks.js";

export interface Quote extends SwapResult {
  tokenIn: Address;
  tokenOut: Address;
  zeroForOne: boolean;
  /** execution price vs mid, bps (fee + impact) */
  costBps: number;
  source: "local" | "quoter";
}

export async function quote(
  net: NetworkConfig,
  pool: PoolSnapshot,
  tokenIn: Address,
  amountIn: bigint,
  opts: { client?: PublicClient; source?: "local" | "quoter" } = {},
): Promise<Quote> {
  const client = opts.client ?? makeClient(net);
  const zeroForOne = getAddress(tokenIn) === getAddress(pool.token0.address);
  if (!zeroForOne && getAddress(tokenIn) !== getAddress(pool.token1.address)) throw new Error(`token ${tokenIn} not in pool`);
  const tokenOut = zeroForOne ? pool.token1.address : pool.token0.address;
  let res: SwapResult;
  let source: Quote["source"] = "local";
  if (opts.source === "quoter") {
    res = await quoterExactInputSingle(net, pool, tokenIn, tokenOut, amountIn);
    source = "quoter";
  } else {
    res = await simulateExactInput(pool, new LiveTickSource(client, pool.address), zeroForOne, amountIn);
  }
  // mid-price value of the input in output units, raw
  const s = Number(pool.sqrtPriceX96) / 2 ** 96;
  const p = s * s; // raw token1 per raw token0
  const midOut = zeroForOne ? Number(amountIn) * p : Number(amountIn) / p;
  const costBps = midOut > 0 ? (1 - Number(res.amountOut) / midOut) * 1e4 : 0;
  return { ...res, tokenIn: getAddress(tokenIn), tokenOut: getAddress(tokenOut), zeroForOne, costBps, source };
}

/**
 * QuoterV2.quoteExactInputSingle through the mirror node's /contracts/call (the hashio relay
 * blacklists the mainnet quoter; the public mainnet mirror answers 429 for it).
 */
export async function quoterExactInputSingle(
  net: NetworkConfig,
  pool: PoolSnapshot,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): Promise<SwapResult> {
  const data = encodeFunctionData({
    abi: quoterV2Abi,
    functionName: "quoteExactInputSingle",
    args: [{ tokenIn, tokenOut, amountIn, fee: pool.fee, sqrtPriceLimitX96: 0n }],
  });
  const res = await fetch(`${net.mirrorUrl}/api/v1/contracts/call`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ block: "latest", data, to: idToLongZero(net.contracts.quoterV2), estimate: false, gas: 400_000 }),
  });
  const j = (await res.json()) as { result?: `0x${string}`; _status?: unknown };
  if (!res.ok || !j.result) throw new Error(`quoter ${res.status}: ${JSON.stringify(j).slice(0, 200)}`);
  const [amountOut, sqrtAfter, crossed] = decodeFunctionResult({ abi: quoterV2Abi, functionName: "quoteExactInputSingle", data: j.result });
  return { amountIn, amountOut, feePaid: 0n, sqrtPriceAfter: sqrtAfter, tickAfter: NaN, ticksCrossed: crossed, partial: false };
}
