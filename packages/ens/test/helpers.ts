import {
  type Address,
  type PublicClient,
  createPublicClient,
  createTestClient,
  createWalletClient,
  erc20Abi,
  http,
  parseAbi,
  parseEther,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { base, hedera, mainnet } from "viem/chains";
import type { TxRecord, Wallet } from "../src/index.js";

export function forkClients(rpcUrl: string) {
  const transport = http(rpcUrl, { timeout: 120_000, retryCount: 3 });
  const publicClient = createPublicClient({ chain: mainnet, transport, pollingInterval: 100 }) as PublicClient;
  const testClient = createTestClient({ chain: mainnet, transport, mode: "anvil" });
  const wallet = (account = privateKeyToAccount(generatePrivateKey())): Wallet => createWalletClient({ chain: mainnet, transport, account }) as Wallet;
  // Fresh key, not anvil's default 0xf39F…: on mainnet that address carries an EIP-7702 delegation
  // whose code rejects onERC1155Received, so registry mints to it revert. Fund it with setBalance.
  return { publicClient, testClient, wallet, breeder: wallet() };
}

/** Move fork time forward and mine, e.g. past the ETHRegistrar commitment age. */
export const warp = (testClient: ReturnType<typeof forkClients>["testClient"]) => async (seconds: number) => {
  await testClient.increaseTime({ seconds });
  await testClient.mine({ blocks: 1 });
};

const USDC_WHALES: Address[] = [
  "0x37305B1cD40574E4C5Ce33f8e8306Be057fD7341",
  "0x55FE002aefF02F77364de339a1292923A15844B8",
  "0x28C6c06298d514Db089934071355E5743bf21d60",
];

/** Impersonate a USDC holder on the fork and move `amount` to `to`. */
export async function fundUsdc(rpcUrl: string, usdc: Address, to: Address, amount: bigint) {
  const { publicClient, testClient } = forkClients(rpcUrl);
  for (const whale of USDC_WHALES) {
    const bal = await publicClient.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [whale] });
    if (bal < amount) continue;
    await testClient.impersonateAccount({ address: whale });
    await testClient.setBalance({ address: whale, value: parseEther("1") });
    const w = createWalletClient({ chain: mainnet, transport: http(rpcUrl), account: whale });
    const hash = await w.writeContract({ address: usdc, abi: erc20Abi, functionName: "transfer", args: [to, amount] });
    await publicClient.waitForTransactionReceipt({ hash });
    await testClient.stopImpersonatingAccount({ address: whale });
    return whale;
  }
  throw new Error("no USDC whale with enough balance at this fork block");
}

/** Clients for the chains the agents' accounts live on (ENSIP-28 code checks). Read-only. */
export function accountChainClients(): Record<number, PublicClient> {
  if (process.env.SKIP_REMOTE_ACCOUNT_CHAINS) return {};
  return {
    295: createPublicClient({ chain: hedera, transport: http(process.env.HEDERA_RPC_URL ?? "https://mainnet.hashio.io/api", { timeout: 20_000 }) }) as PublicClient,
    8453: createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL ?? "https://mainnet.base.org", { timeout: 20_000 }) }) as PublicClient,
  };
}

/** Chainlink ETH/USD on mainnet, read from the fork. */
export async function ethUsd(publicClient: PublicClient): Promise<number> {
  const [, answer] = await publicClient.readContract({
    address: "0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419",
    abi: parseAbi(["function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)"]),
    functionName: "latestRoundData",
  });
  return Number(answer) / 1e8;
}

export function gasTable(txs: TxRecord[], ethPrice: number, gweiList: number[]): string {
  const rows = new Map<string, { n: number; gas: bigint; min: bigint; max: bigint }>();
  for (const t of txs) {
    const r = rows.get(t.op) ?? { n: 0, gas: 0n, min: t.gasUsed, max: t.gasUsed };
    r.n++;
    r.gas += t.gasUsed;
    r.min = t.gasUsed < r.min ? t.gasUsed : r.min;
    r.max = t.gasUsed > r.max ? t.gasUsed : r.max;
    rows.set(t.op, r);
  }
  const usd = (gas: bigint, gwei: number) => ((Number(gas) * gwei * 1e-9 * ethPrice).toFixed(4));
  const head = `| op | txs | gas (avg) | gas (min-max) | ${gweiList.map((g) => `$ @${g} gwei (avg)`).join(" | ")} |`;
  const sep = `|---|---|---|---|${gweiList.map(() => "---").join("|")}|`;
  const lines = [...rows].map(([op, r]) => {
    const avg = r.gas / BigInt(r.n);
    return `| ${op} | ${r.n} | ${avg} | ${r.min}-${r.max} | ${gweiList.map((g) => usd(avg, g)).join(" | ")} |`;
  });
  const total = txs.reduce((a, t) => a + t.gasUsed, 0n);
  lines.push(`| **total (this run)** | ${txs.length} | ${total} | | ${gweiList.map((g) => usd(total, g)).join(" | ")} |`);
  return [`ETH/USD ${ethPrice.toFixed(2)} (Chainlink, fork block)`, head, sep, ...lines].join("\n");
}
