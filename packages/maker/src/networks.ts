/**
 * SaucerSwap V2 deployments and market plumbing per Hedera network.
 * Every id below was checked against docs.saucerswap.finance/developers/contracts
 * and the mirror node on 2026-12-03 (see NOTES.md).
 */
import type { Address } from "viem";

export type HederaNetwork = "mainnet" | "testnet";

export interface TokenMeta {
  tokenId: string; // 0.0.x
  address: Address; // long-zero EVM address of the HTS token
  symbol: string;
  decimals: number;
}

export interface PoolConfig {
  /** SaucerSwap REST pool id (V2 sequence) */
  poolId: number;
  contractId: string;
  /** CREATE2 address: pools are NOT long-zero */
  address: Address;
  fee: number; // hundredths of a bip
  tickSpacing: number;
  token0: TokenMeta;
  token1: TokenMeta;
  /** which side is WHBAR (paid / received as native HBAR) */
  whbarIndex: 0 | 1;
  /** how the non-HBAR side is valued in USD */
  valuation: "usd-par" | "pool-implied";
}

export interface NetworkConfig {
  network: HederaNetwork;
  chainId: number;
  caip2: "hedera:mainnet" | "hedera:testnet";
  rpcUrl: string;
  mirrorUrl: string;
  saucerApi: string;
  contracts: {
    factory: string;
    swapRouter: string;
    quoterV2: string;
    positionManager: string;
    lpNftToken: string;
    whbarContract: string;
    whbarToken: string;
    whbarHelper: string;
    tickLens?: string;
  };
  /** Chainlink HBAR/USD push feed (8 decimals, 24h heartbeat, 0.5% deviation) */
  chainlinkHbarUsd: Address;
  /** On this network the Chainlink price is a real-market price that the pool should track */
  oracleTracksPool: boolean;
  /** QuoterV2 reachable over the public relay / mirror (mainnet quoter is blocked on hashio and 429 on the public mirror) */
  quoterReachable: boolean;
  defaultPool: PoolConfig;
}

export const WHBAR_DECIMALS = 8;

export const MAINNET: NetworkConfig = {
  network: "mainnet",
  chainId: 295,
  caip2: "hedera:mainnet",
  rpcUrl: "https://mainnet.hashio.io/api",
  mirrorUrl: "https://mainnet.mirrornode.hedera.com",
  saucerApi: "https://api.saucerswap.finance",
  contracts: {
    factory: "0.0.3946833",
    swapRouter: "0.0.3949434",
    quoterV2: "0.0.3949424",
    positionManager: "0.0.4053945", // NonfungiblePositionManagerV2
    lpNftToken: "0.0.4054027",
    whbarContract: "0.0.1456985",
    whbarToken: "0.0.1456986",
    whbarHelper: "0.0.5808826",
    tickLens: "0.0.3948950",
  },
  chainlinkHbarUsd: "0xAF685FB45C12b92b5054ccb9313e135525F9b5d5",
  oracleTracksPool: true,
  quoterReachable: false,
  defaultPool: {
    poolId: 9,
    contractId: "0.0.3964804",
    address: "0xc5b707348da504e9be1bd4e21525459830e7b11d",
    fee: 1500,
    tickSpacing: 30,
    token0: { tokenId: "0.0.456858", address: "0x000000000000000000000000000000000006f89a", symbol: "USDC", decimals: 6 },
    token1: { tokenId: "0.0.1456986", address: "0x0000000000000000000000000000000000163b5a", symbol: "WHBAR", decimals: 8 },
    whbarIndex: 1,
    valuation: "usd-par",
  },
};

export const TESTNET: NetworkConfig = {
  network: "testnet",
  chainId: 296,
  caip2: "hedera:testnet",
  rpcUrl: "https://testnet.hashio.io/api",
  mirrorUrl: "https://testnet.mirrornode.hedera.com",
  saucerApi: "https://test-api.saucerswap.finance",
  contracts: {
    factory: "0.0.1197038",
    swapRouter: "0.0.1414040",
    quoterV2: "0.0.1390002",
    positionManager: "0.0.1308184",
    lpNftToken: "0.0.1310436",
    whbarContract: "0.0.15057",
    whbarToken: "0.0.15058",
    whbarHelper: "0.0.5286055",
  },
  chainlinkHbarUsd: "0x59bC155EB6c6C415fE43255aF66EcF0523c92B4a",
  // testnet pools are not arbitraged: "USDC" 0.0.5449 trades near 0.42 HBAR
  oracleTracksPool: false,
  quoterReachable: true,
  defaultPool: {
    poolId: 91,
    contractId: "0.0.9283328",
    address: "0x914b98992d7ed602d1f5d9084ece8160fc0e741a",
    fee: 3000,
    tickSpacing: 60,
    token0: { tokenId: "0.0.5449", address: "0x0000000000000000000000000000000000001549", symbol: "USDC", decimals: 6 },
    token1: { tokenId: "0.0.15058", address: "0x0000000000000000000000000000000000003ad2", symbol: "WHBAR", decimals: 8 },
    whbarIndex: 1,
    valuation: "pool-implied",
  },
};

/** Other pools worth knowing. Testnet HBAR/SAUCE has WHBAR as token0 (the opposite orientation of pool 91). */
export const EXTRA_POOLS = {
  testnetHbarSauce: {
    poolId: 1,
    contractId: "0.0.2661057",
    address: "0x37814edc1ae88cf27c0c346648721fb04e7e0ae7",
    fee: 3000,
    tickSpacing: 60,
    token0: { tokenId: "0.0.15058", address: "0x0000000000000000000000000000000000003ad2", symbol: "WHBAR", decimals: 8 },
    token1: { tokenId: "0.0.1183558", address: "0x0000000000000000000000000000000000120f46", symbol: "SAUCE", decimals: 6 },
    whbarIndex: 0,
    valuation: "pool-implied",
  },
  mainnetHbarUsdcHts: {
    // bridged USDC[hts] 0.0.1055459, much thinner than pool 9
    poolId: 10,
    contractId: "0.0.3964808",
    address: "0x2a286e6498d248974d97f18b9fff4a23487ba00d",
    fee: 1500,
    tickSpacing: 30,
    token0: { tokenId: "0.0.1055459", address: "0x0000000000000000000000000000000000101ae3", symbol: "USDC[hts]", decimals: 6 },
    token1: { tokenId: "0.0.1456986", address: "0x0000000000000000000000000000000000163b5a", symbol: "WHBAR", decimals: 8 },
    whbarIndex: 1,
    valuation: "usd-par",
  },
} satisfies Record<string, PoolConfig>;

export const NETWORKS: Record<HederaNetwork, NetworkConfig> = { mainnet: MAINNET, testnet: TESTNET };

export function networkConfig(n: HederaNetwork): NetworkConfig {
  return NETWORKS[n];
}

/** Fee tier -> tick spacing (read from the factory on both networks: 1500 is SaucerSwap-specific) */
export const FEE_TICK_SPACING: Record<number, number> = { 500: 10, 1500: 30, 3000: 60, 10000: 200 };
