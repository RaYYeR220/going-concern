import { createPublicClient, createWalletClient, http, parseAbi, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { randomBytes } from "node:crypto";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;
const ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address to, uint256 value) returns (bool)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);

/**
 * Base-side money moves. Agents hold USDC on Base for upstream inference but
 * never hold ETH: when an agent's USDC has to move (seed in, sweep out), the
 * agent signs an EIP-3009 authorization and the breeder relays it and pays gas.
 */
export class BaseMoney {
  private pub;
  private relayer;

  constructor(rpc: string, relayerKey: Hex) {
    this.pub = createPublicClient({ chain: base, transport: http(rpc) });
    this.relayer = createWalletClient({ chain: base, transport: http(rpc), account: privateKeyToAccount(relayerKey) });
  }

  usdcBalance(addr: Hex): Promise<bigint> {
    return this.pub.readContract({ address: USDC, abi: ABI, functionName: "balanceOf", args: [addr] });
  }

  ethBalance(addr: Hex): Promise<bigint> {
    return this.pub.getBalance({ address: addr });
  }

  /** relayer → to, plain transfer (genesis seeding) */
  async sendFromRelayer(to: Hex, amount: bigint): Promise<Hex> {
    const hash = await this.relayer.writeContract({ address: USDC, abi: ABI, functionName: "transfer", args: [to, amount] });
    await this.pub.waitForTransactionReceipt({ hash });
    return hash;
  }

  /** from (any key) → to, signed by `from`, relayed by the breeder */
  async sendWithAuthorization(fromKey: Hex, to: Hex, amount: bigint): Promise<Hex> {
    const from = privateKeyToAccount(fromKey);
    const nonce = `0x${randomBytes(32).toString("hex")}` as Hex;
    const validAfter = 0n;
    const validBefore = BigInt(Math.floor(Date.now() / 1000) + 600);
    const sig = await from.signTypedData({
      domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC },
      types: {
        TransferWithAuthorization: [
          { name: "from", type: "address" },
          { name: "to", type: "address" },
          { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" },
          { name: "validBefore", type: "uint256" },
          { name: "nonce", type: "bytes32" },
        ],
      },
      primaryType: "TransferWithAuthorization",
      message: { from: from.address, to, value: amount, validAfter, validBefore, nonce },
    });
    const r = `0x${sig.slice(2, 66)}` as Hex;
    const s = `0x${sig.slice(66, 130)}` as Hex;
    const v = Number.parseInt(sig.slice(130, 132), 16);
    const hash = await this.relayer.writeContract({
      address: USDC,
      abi: ABI,
      functionName: "transferWithAuthorization",
      args: [from.address, to, amount, validAfter, validBefore, nonce, v, r, s],
    });
    await this.pub.waitForTransactionReceipt({ hash });
    return hash;
  }
}
