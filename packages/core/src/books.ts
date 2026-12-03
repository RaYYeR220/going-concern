/**
 * Book entries: every revenue, cost and capital movement an agent makes is
 * written to its own HCS topic as one of these. The verifier never trusts the
 * message body alone: each entry carries a txRef that is re-checked on chain.
 */
export type Chain = "hedera:mainnet" | "hedera:testnet" | "eip155:8453" | "eip155:1";

export type Asset =
  | { kind: "hbar" }
  | { kind: "hts"; tokenId: string; decimals: number; symbol: string }
  | { kind: "erc20"; address: `0x${string}`; decimals: number; symbol: string }
  | { kind: "native-evm"; symbol: string };

/** who paid us / who we paid */
export type CounterpartyClass =
  | "external" // anyone not controlled by the builder: counts as revenue
  | "demo" // the builder-funded judge button: shown, never counted as revenue
  | "internal" // a sibling agent or the breeder: excluded from P&L
  | "network" // chain fees
  | "vendor"; // upstream suppliers (inference, data)

export type EntryKind = "revenue" | "cost" | "capital-in" | "capital-out";

export interface BookEntry {
  v: 1;
  agent: string; // ENS label, e.g. "g0-ash"
  kind: EntryKind;
  category: string; // "inference-sale" | "upstream-inference" | "lp-fees" | "gas" | "hcs" | "seed" | "spawn-child" | "sweep-to-parent" | ...
  amount: string; // integer string in the asset's smallest unit
  asset: Asset;
  chain: Chain;
  txRef: string; // Hedera tx id (0.0.x@s.n) or 0x hash
  counterparty: string; // account id / address / vendor host
  counterpartyClass: CounterpartyClass;
  usdMicros: string; // valuation at entry time, 1e-6 USD, integer string
  at: string; // ISO timestamp
  note?: string;
}

export const USD_MICROS = 1_000_000n;
