/** Shapes returned by the fleet host (apps/host/src/api.ts). Amounts are USD micros as strings unless noted. */

export type AgentStatus = "pending" | "alive" | "dying" | "dead";
export type Species = "merchant" | "maker";

export interface MerchantGenome {
  species: "merchant";
  upstream: string;
  priceMicros: number;
  maxTokens: number;
  priceStep: number;
  reserveRatio: number;
  product: string;
}

export interface MakerGenome {
  species: "maker";
  widthBps: number;
  rebalanceTriggerFrac: number;
  volLookbackHours: number;
  volMultiplier: number;
  deployFrac: number;
}

export type Genome = MerchantGenome | MakerGenome;

export interface FleetAgent {
  label: string;
  ens: string | null;
  status: AgentStatus;
  species: Species;
  generation: number;
  parent: string | null;
  genome: Genome;
  genomeSummary: string;
  accountId: string;
  evm: string;
  booksTopic: string;
  bornAt: string;
  diedAt: string | null;
  causeOfDeath: string | null;
  equityMicros: string | null;
  /** not returned by the host today; read when present */
  toppedUpMicros?: string;
}

export interface Fleet {
  network: string;
  fleetTopic: string;
  genesisAt: string | null;
  epochHours: number;
  lastEpochAt: string | null;
  agents: FleetAgent[];
  /** proposed: the verifier's no-top-up result, served by the host */
  toppedUpMicros?: string | null;
}

export type CounterpartyClass = "external" | "demo" | "internal" | "network" | "vendor";
export type EntryKind = "revenue" | "cost" | "capital-in" | "capital-out";

export type Asset =
  | { kind: "hbar" }
  | { kind: "hts"; tokenId: string; decimals: number; symbol: string }
  | { kind: "erc20"; address: string; decimals: number; symbol: string }
  | { kind: "native-evm"; symbol: string };

export interface BookEntry {
  v: 1;
  agent: string;
  kind: EntryKind;
  category: string;
  amount: string;
  asset: Asset;
  chain: string;
  txRef: string;
  counterparty: string;
  counterpartyClass: CounterpartyClass;
  usdMicros: string;
  at: string;
  note?: string;
}

export interface LedgerRow {
  seq: number;
  hcsTx: string;
  entry: BookEntry;
  hashscan: string | null;
}

export interface Decision {
  agent: string;
  at: string;
  kind: string;
  body: Record<string, unknown>;
  hcsTx: string | null;
}

export interface AgentDetail {
  label: string;
  generation: number;
  parent: string | null;
  species: Species;
  genome: Genome;
  evm: string;
  accountId: string;
  booksTopic: string;
  status: AgentStatus;
  bornAt: string;
  diedAt: string | null;
  causeOfDeath: string | null;
  ensName: string | null;
  genomeSummary: string;
  entries: LedgerRow[];
  decisions: Decision[];
}

export type Verdict = "verified" | "mismatch" | "missing" | "pending" | "error" | "unverifiable";

export interface CheckedEntry {
  seq: number;
  at: string;
  entry: BookEntry;
  verdict: Verdict;
  why?: string;
  chainUsdMicros?: string;
  chainCounterparty?: string;
  chainClass?: CounterpartyClass;
  multiSender?: boolean;
  duplicate?: boolean;
}

export interface AuditBooks {
  agent: string;
  accountId: string;
  entries: CheckedEntry[];
  revenueExternal: string;
  revenueDemo: string;
  vendorCosts: string;
  demoCosts: string;
  networkFeesTinybar: string;
  networkFees: string;
  operatingProfit: string;
  unverified: number;
  errors: number;
  externalPayers: string[];
}

export interface Pick6 {
  revenueExternal: string;
  revenueDemo: string;
  vendorCosts: string;
  networkFees: string;
  operatingProfit: string;
  unverified: string | number;
  errors?: string | number;
}

export interface Standing {
  label: string;
  species: string;
  generation: number;
  ageEpochs: number;
  equityMicros: string;
  uncertain?: boolean;
  epoch: Pick6;
  lifetime: Pick6 & { externalPayers: string[] };
}

export interface EpochAction {
  kind: "death" | "birth" | string;
  label: string;
  why: string;
}

export interface EpochReport {
  epoch: number;
  since: string;
  at: string;
  standings: Standing[];
  actions: EpochAction[];
  failures: { step: string; label: string; error: string }[];
  alive: string[];
  /** proposed: why the best earner did not fund a child this epoch */
  noBirth?: string;
}

export interface EpochRow {
  n: number;
  at: string;
  report: EpochReport;
  hcsTx: string | null;
}

export interface FeedRow {
  seq: number;
  /** HCS consensus timestamp ("seconds.nanos") */
  at: string;
  body: FeedBody | string;
}

export type FeedBody =
  | {
      v: 1;
      t: "birth";
      at: string;
      label: string;
      generation: number;
      parent: string | null;
      species: Species;
      genome: Genome;
      genomeSummary?: string;
      account: string;
      evm?: string;
      books: string;
      seedUsdMicros?: string;
      reason?: string;
    }
  | {
      v: 1;
      t: "death";
      at: string;
      label: string;
      cause: string;
      heir: string;
      accountDeleteTx: string | null;
      baseTx: string | null;
      estateTxs?: string[];
      ensTxs?: string[];
    }
  | {
      v: 1;
      t: "epoch";
      at: string;
      epoch: number;
      since: string | null;
      actions?: EpochAction[];
      alive: string[];
      failures?: number;
      standings?: { l: string; eq: string; op: string; rev: string }[];
    }
  | { v: 1; t: "builder-accounts"; at: string; builder: string[]; demo: string[] }
  | { v: 1; t: string; at: string; [k: string]: unknown };

export interface HireResult {
  ok?: boolean;
  status?: number;
  answer?: string;
  payment?: { tx: string; hashscan: string; payer?: string };
  upstreamPayment?: string | null;
  error?: string;
}

export interface RedteamResult {
  refused?: boolean;
  reason?: string;
  hcsTx?: string | null;
  topic?: string;
  tx?: string;
  warning?: string;
  error?: string;
}

/** Where a page's numbers came from. */
export type Source = "live" | "sample";

export interface Sourced<T> {
  data: T;
  source: Source;
}
