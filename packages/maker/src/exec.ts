/**
 * Executors turn plan steps into transactions.
 *  - DryRunExecutor: free. Simulates contract calls with eth_call/eth_estimateGas through the relay
 *    (mirror-node EVM), never signs. Native steps are priced, not simulated.
 *  - EvmExecutor: signs EVM transactions with the agent's ECDSA key and sends them through the
 *    JSON-RPC relay. Native steps go through the HTS token facades (HIP-719 associate, HIP-218 approve).
 *  - HieroExecutor: signs HAPI transactions with @hiero-ledger/sdk (TokenAssociate,
 *    AccountAllowanceApprove, ContractExecute). Cheapest and most explicit for the native steps.
 * After a live step, settle() pulls the call result, gas used and the charged fee from the mirror node.
 */
import {
  createWalletClient,
  decodeFunctionResult,
  encodeFunctionData,
  defineChain,
  http,
  toHex,
  hexToBytes,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  AccountAllowanceApproveTransaction,
  Client,
  ContractExecuteTransaction,
  ContractId,
  Hbar,
  PrivateKey,
  TokenAssociateTransaction,
} from "@hiero-ledger/sdk";
import { htsFungibleFacadeAbi, htsNftFacadeAbi, positionManagerAbi, swapRouterAbi } from "./abi.js";
import { getChargedFee, getContractResult, idToLongZero, mirrorTxIdToHedera, tinybarToWeibar } from "./hedera.js";
import { makeClient } from "./pool.js";
import type { NetworkConfig } from "./networks.js";
import type { Step } from "./plan.js";

export interface StepOutcome {
  step: Step;
  ok: boolean;
  mode: Executor["mode"];
  /** Hedera transaction id 0.0.x@s.n (live modes) */
  txRef?: string;
  evmHash?: Hex;
  consensusTimestamp?: string;
  gasUsed?: bigint;
  chargedTinybar?: bigint;
  /** raw return data of the contract call (multicall bytes[]) */
  returnData?: Hex;
  /** dry-run: gas estimate from the simulator */
  gasEstimate?: bigint;
  error?: string;
  note?: string;
}

export interface Executor {
  readonly mode: "dry-run" | "evm" | "hiero";
  readonly live: boolean;
  execute(step: Step): Promise<StepOutcome>;
}

function errText(e: unknown): string {
  const x = e as { shortMessage?: string; details?: string; message?: string };
  return [x.shortMessage, x.details].filter(Boolean).join(" | ") || x.message || String(e);
}

export class DryRunExecutor implements Executor {
  readonly mode = "dry-run" as const;
  readonly live = false;
  constructor(
    private net: NetworkConfig,
    private from: `0x${string}`,
    private client: PublicClient = makeClient(net),
  ) {}

  async execute(step: Step): Promise<StepOutcome> {
    if (step.kind !== "contract-call") return { step, ok: true, mode: this.mode, note: `native step not simulated; est US$${step.estUsd.toFixed(3)}` };
    const req = { account: this.from, to: step.to, data: step.data, value: tinybarToWeibar(step.valueTinybar) };
    let returnData: Hex | undefined;
    try {
      returnData = (await this.client.call({ ...req, gas: step.gasLimit })).data;
    } catch (e) {
      const error = errText(e);
      // The mirror-node simulator cannot mint the LP NFT serial (INVALID_NFT_ID) even when the
      // pool side of mint succeeded; a revert this late means the HBAR/allowance path passed.
      const note = /INVALID_NFT_ID/.test(error) ? "simulation passed pool.mint and failed only at the simulated NFT mint (known simulator limitation)" : undefined;
      return { step, ok: false, mode: this.mode, error, note };
    }
    let gasEstimate: bigint | undefined;
    try {
      gasEstimate = await this.client.estimateGas(req);
    } catch {
      /* call succeeded; estimate is optional */
    }
    return { step, ok: true, mode: this.mode, returnData, gasEstimate };
  }
}

export class EvmExecutor implements Executor {
  readonly mode = "evm" as const;
  readonly live = true;
  private wallet;
  constructor(
    private net: NetworkConfig,
    privateKeyHex: Hex,
  ) {
    const chain = defineChain({
      id: net.chainId,
      name: `Hedera ${net.network}`,
      nativeCurrency: { name: "HBAR", symbol: "HBAR", decimals: 18 },
      rpcUrls: { default: { http: [net.rpcUrl] } },
    });
    this.wallet = createWalletClient({ account: privateKeyToAccount(privateKeyHex), chain, transport: http(net.rpcUrl, { timeout: 60_000 }) });
  }

  get address() {
    return this.wallet.account.address;
  }

  private async send(step: Step, to: `0x${string}`, data: Hex, valueTinybar: bigint, gas: bigint): Promise<StepOutcome> {
    try {
      const hash = await this.wallet.sendTransaction({ to, data, value: tinybarToWeibar(valueTinybar), gas });
      return { step, ok: true, mode: this.mode, evmHash: hash };
    } catch (e) {
      return { step, ok: false, mode: this.mode, error: errText(e) };
    }
  }

  async execute(step: Step): Promise<StepOutcome> {
    switch (step.kind) {
      case "contract-call":
        return this.send(step, step.to, step.data, step.valueTinybar, step.gasLimit);
      case "associate": {
        // one facade call per token (HIP-719)
        let last: StepOutcome = { step, ok: true, mode: this.mode };
        for (const t of step.tokenIds) {
          last = await this.send(step, idToLongZero(t), encodeAssociate(), 0n, 1_000_000n);
          if (!last.ok) return last;
        }
        return last;
      }
      case "approve-ft":
        return this.send(step, idToLongZero(step.tokenId), encodeApprove(idToLongZero(step.spender), step.amount), 0n, 1_000_000n);
      case "approve-nft-all":
        return this.send(step, idToLongZero(step.tokenId), encodeSetApprovalForAll(idToLongZero(step.spender)), 0n, 1_000_000n);
    }
  }
}

const encodeAssociate = () => encodeFunctionData({ abi: htsFungibleFacadeAbi, functionName: "associate" });
const encodeApprove = (spender: `0x${string}`, amount: bigint) => encodeFunctionData({ abi: htsFungibleFacadeAbi, functionName: "approve", args: [spender, amount] });
const encodeSetApprovalForAll = (op: `0x${string}`) => encodeFunctionData({ abi: htsNftFacadeAbi, functionName: "setApprovalForAll", args: [op, true] });

export class HieroExecutor implements Executor {
  readonly mode = "hiero" as const;
  readonly live = true;
  private client: Client;
  constructor(
    private net: NetworkConfig,
    private accountId: string,
    privateKeyHex: string,
  ) {
    this.client = (net.network === "mainnet" ? Client.forMainnet() : Client.forTestnet()).setOperator(accountId, PrivateKey.fromStringECDSA(privateKeyHex));
  }

  close() {
    this.client.close();
  }

  async execute(step: Step): Promise<StepOutcome> {
    try {
      switch (step.kind) {
        case "associate": {
          const r = await new TokenAssociateTransaction().setAccountId(this.accountId).setTokenIds(step.tokenIds).execute(this.client);
          const rec = await r.getRecord(this.client);
          return { step, ok: true, mode: this.mode, txRef: r.transactionId.toString(), chargedTinybar: BigInt(rec.transactionFee.toTinybars().toString()) };
        }
        case "approve-ft": {
          const r = await new AccountAllowanceApproveTransaction().approveTokenAllowance(step.tokenId, this.accountId, step.spender, step.amount).execute(this.client);
          const rec = await r.getRecord(this.client);
          return { step, ok: true, mode: this.mode, txRef: r.transactionId.toString(), chargedTinybar: BigInt(rec.transactionFee.toTinybars().toString()) };
        }
        case "approve-nft-all": {
          const r = await new AccountAllowanceApproveTransaction().approveTokenNftAllowanceAllSerials(step.tokenId, this.accountId, step.spender).execute(this.client);
          const rec = await r.getRecord(this.client);
          return { step, ok: true, mode: this.mode, txRef: r.transactionId.toString(), chargedTinybar: BigInt(rec.transactionFee.toTinybars().toString()) };
        }
        case "contract-call": {
          const r = await new ContractExecuteTransaction()
            .setContractId(ContractId.fromString(step.contractId))
            .setGas(Number(step.gasLimit))
            .setPayableAmount(Hbar.fromTinybars(step.valueTinybar.toString()))
            .setFunctionParameters(hexToBytes(step.data))
            .execute(this.client);
          const rec = await r.getRecord(this.client);
          const res = rec.contractFunctionResult;
          return {
            step,
            ok: true,
            mode: this.mode,
            txRef: r.transactionId.toString(),
            chargedTinybar: BigInt(rec.transactionFee.toTinybars().toString()),
            gasUsed: res ? BigInt(res.gasUsed.toString()) : undefined,
            returnData: res ? toHex(res.bytes) : undefined,
            consensusTimestamp: rec.consensusTimestamp.toString(),
          };
        }
      }
    } catch (e) {
      return { step, ok: false, mode: this.mode, error: errText(e) };
    }
  }
}

/** Fill in return data, gas used, charged fee and the Hedera tx id for an EVM-path outcome. */
export async function settle(net: NetworkConfig, o: StepOutcome): Promise<StepOutcome> {
  if (o.mode === "dry-run") return o;
  if (!o.evmHash || o.returnData) return o;
  const r = await getContractResult(net, o.evmHash);
  const fee = await getChargedFee(net, r.timestamp);
  return {
    ...o,
    ok: o.ok && r.result === "SUCCESS",
    error: r.error_message ?? o.error,
    returnData: r.call_result,
    gasUsed: BigInt(r.gas_used),
    chargedTinybar: fee.chargedTinybar,
    consensusTimestamp: r.timestamp,
    txRef: mirrorTxIdToHedera(fee.transactionId),
  };
}

// ---------------------------------------------------------------- result decoding

export type Decoded =
  | { op: "mint"; serial: bigint; liquidity: bigint; amount0: bigint; amount1: bigint }
  | { op: "collect"; fees0: bigint; fees1: bigint }
  | { op: "close"; principal0: bigint; principal1: bigint; fees0: bigint; fees1: bigint }
  | { op: "swap"; amountOut: bigint }
  | { op: "increase" };

/** Decode a multicall return built by plan.ts. */
export function decodeStepResult(step: Extract<Step, { kind: "contract-call" }>, returnData: Hex): Decoded {
  const abi = step.op === "swap" ? swapRouterAbi : positionManagerAbi;
  const results = decodeFunctionResult({ abi, functionName: "multicall", data: returnData }) as readonly Hex[];
  const collectPair = (i: number) => decodeFunctionResult({ abi: positionManagerAbi, functionName: "collect", data: results[i]! });
  switch (step.op) {
    case "mint": {
      const [serial, liquidity, amount0, amount1] = decodeFunctionResult({ abi: positionManagerAbi, functionName: "mint", data: results[0]! });
      return { op: "mint", serial, liquidity, amount0, amount1 };
    }
    case "collect": {
      const a = collectPair(0);
      const b = collectPair(1);
      return { op: "collect", fees0: a[0] + b[0], fees1: a[1] + b[1] };
    }
    case "close": {
      let i = 0;
      let p0 = 0n;
      let p1 = 0n;
      if (step.meta.hasDecrease) {
        [p0, p1] = decodeFunctionResult({ abi: positionManagerAbi, functionName: "decreaseLiquidity", data: results[0]! });
        i = 1;
      }
      const a = collectPair(i);
      const b = collectPair(i + 1);
      const t0 = a[0] + b[0];
      const t1 = a[1] + b[1];
      return { op: "close", principal0: p0, principal1: p1, fees0: t0 - p0, fees1: t1 - p1 };
    }
    case "swap": {
      const amountOut = decodeFunctionResult({ abi: swapRouterAbi, functionName: "exactInput", data: results[0]! });
      return { op: "swap", amountOut };
    }
    case "increase":
      return { op: "increase" };
  }
}
