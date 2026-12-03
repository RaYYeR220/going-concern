import { z } from "zod";

/**
 * Network-level constants. Everything that differs between testnet and
 * mainnet lives here so the rest of the host never branches on a string.
 */
export type HederaNet = "testnet" | "mainnet";

export interface NetConstants {
  caip2: "hedera:testnet" | "hedera:mainnet";
  mirror: string;
  usdc: { tokenId: string; evm: `0x${string}`; decimals: 6 };
  facilitator: string;
  hashscan: string;
}

export const NETS: Record<HederaNet, NetConstants> = {
  testnet: {
    caip2: "hedera:testnet",
    mirror: "https://testnet.mirrornode.hedera.com",
    usdc: { tokenId: "0.0.429274", evm: "0x0000000000000000000000000000000000068cda", decimals: 6 },
    facilitator: "https://api.testnet.blocky402.com",
    hashscan: "https://hashscan.io/testnet",
  },
  mainnet: {
    caip2: "hedera:mainnet",
    mirror: "https://mainnet.mirrornode.hedera.com",
    usdc: { tokenId: "0.0.456858", evm: "0x000000000000000000000000000000000006f89a", decimals: 6 },
    facilitator: "https://api.blocky402.com",
    hashscan: "https://hashscan.io/mainnet",
  },
};

const Env = z.object({
  HEDERA_NETWORK: z.enum(["testnet", "mainnet"]).default("testnet"),
  /** ECDSA hex key of the breeder (fleet treasury + ENS owner on Ethereum) */
  BREEDER_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
  /** master key that encrypts agent keys at rest (32 bytes hex) */
  VAULT_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/),
  DATA_DIR: z.string().default("./data"),
  PUBLIC_URL: z.string().url().default("http://localhost:8787"),
  PORT: z.coerce.number().default(8787),
  BASE_RPC: z.string().url().default("https://base-rpc.publicnode.com"),
  /** upstream inference vendor; "offline" is for unit tests only and is refused on mainnet */
  UPSTREAM: z.enum(["telnyx", "blockrun", "offline"]).default("telnyx"),
  /** optional override of the x402 facilitator */
  FACILITATOR_URL: z.string().url().optional(),
  EPOCH_HOURS: z.coerce.number().default(6),
  MAX_ALIVE: z.coerce.number().default(6),
});

export type Config = z.infer<typeof Env> & { net: NetConstants };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = Env.parse(env);
  if (parsed.HEDERA_NETWORK === "mainnet" && parsed.UPSTREAM === "offline") {
    throw new Error("UPSTREAM=offline is not allowed on mainnet");
  }
  const net = NETS[parsed.HEDERA_NETWORK];
  return { ...parsed, net: { ...net, facilitator: parsed.FACILITATOR_URL ?? net.facilitator } };
}
