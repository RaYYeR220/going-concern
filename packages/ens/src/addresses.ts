import { addEnsContracts } from "@ensdomains/ensjs";
import type { Address } from "viem";
import { mainnet, sepolia } from "viem/chains";

/** ENSv2 contracts this package touches. */
export interface EnsV2Addresses {
  universalResolver: Address;
  universalHelper: Address;
  /** `.eth` PermissionedRegistry */
  ethRegistry: Address;
  ethRegistrar: Address;
  /** VerifiableFactory used for PermissionedResolver proxies */
  verifiableFactory: Address;
  permissionedResolverImpl: Address;
  /** VerifiableFactory instance ensjs pairs with the UserRegistry implementation */
  userRegistryFactory: Address;
  userRegistryImpl: Address;
  /** registration payment token (USDC on mainnet, MockUSDC on Sepolia) */
  paymentToken: Address;
}

export type EnsChainId = 1 | 11155111;

/**
 * Canonical ENSv2 addresses, taken from `@ensdomains/ensjs` `addEnsContracts`
 * (5.4.0). The docs Deployments page and `contracts-v2/main` deployment
 * folders are stale; ensjs matches what the Universal Resolver walks.
 */
export function ensV2Addresses(chainId: EnsChainId): EnsV2Addresses {
  const chain = addEnsContracts(chainId === 1 ? mainnet : sepolia);
  const c = chain.contracts as unknown as Record<string, { address: Address }>;
  const pick = (k: string): Address => {
    const v = c[k]?.address;
    if (!v) throw new Error(`ensjs has no ${k} for chain ${chainId}`);
    return v;
  };
  return {
    universalResolver: pick("ensUniversalResolver"),
    universalHelper: pick("ensUniversalHelper"),
    ethRegistry: pick("ensRegistry"),
    ethRegistrar: pick("ensEthRegistrar"),
    verifiableFactory: pick("ensVerifiableFactory"),
    permissionedResolverImpl: pick("ensPermissionedResolverImpl"),
    userRegistryFactory: pick("ensUserRegistryFactory"),
    userRegistryImpl: pick("ensUserRegistryImpl"),
    paymentToken: pick("usdc"),
  };
}

/**
 * ERC-8004 IdentityRegistry deployments (erc-8004/erc-8004-contracts README).
 * Mainnets share 0x8004A169…, testnets share 0x8004A818…. Note that the
 * testnet address also has code on Ethereum mainnet (same implementation),
 * but the README names 0x8004A169… as the canonical mainnet registry.
 */
export const ERC8004_IDENTITY_REGISTRY: Record<number, Address> = {
  1: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
  8453: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
  11155111: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
  84532: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
  296: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
};

/** Hedera chain ids on the JSON-RPC relay (EVM side). */
export const HEDERA_MAINNET_CHAIN_ID = 295;
export const HEDERA_TESTNET_CHAIN_ID = 296;
export const BASE_CHAIN_ID = 8453;
