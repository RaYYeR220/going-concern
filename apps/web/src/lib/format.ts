/** Formatting and explorer links. Money is tiny here: always four decimals, never rounded to cents. */

export const FLOOR_MICROS = 250_000;
export const CHILD_GATE_MICROS = 1_000_000;

export function micros(v: string | number | bigint | null | undefined): number {
  if (v === null || v === undefined || v === "") return 0;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** $0.0050 · -$0.0352 */
export function usd4(v: string | number | bigint | null | undefined): string {
  const m = micros(v);
  const s = (Math.abs(m) / 1e6).toFixed(4);
  return m < 0 ? `-$${s}` : `$${s}`;
}

/** +$0.0050 / -$0.0020 */
export function usdSigned(v: string | number | bigint | null | undefined): string {
  const m = micros(v);
  return m > 0 ? `+${usd4(m)}` : usd4(m);
}

/** $13.80 for totals that are naturally in dollars */
export function usd2(v: string | number | bigint | null | undefined): string {
  const m = micros(v);
  const s = (Math.abs(m) / 1e6).toFixed(2);
  return m < 0 ? `-$${s}` : `$${s}`;
}

export const int = (n: number) => n.toLocaleString("en-US");

/** ISO strings and HCS consensus timestamps ("1764812345.123456789") to epoch ms */
export function toMs(t: string | null | undefined): number {
  if (!t) return NaN;
  if (/^\d{9,11}(\.\d+)?$/.test(t)) return Math.round(Number(t) * 1000);
  return Date.parse(t);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Dec 4, 18:00 UTC */
export function when(t: string | null | undefined): string {
  const ms = toMs(t);
  if (!Number.isFinite(ms)) return "—";
  const d = new Date(ms);
  const mon = d.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  return `${mon} ${d.getUTCDate()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** 18:00 */
export function hhmm(t: string | null | undefined): string {
  const ms = toMs(t);
  if (!Number.isFinite(ms)) return "—";
  const d = new Date(ms);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

/** Dec 4 18:00:12 */
export function stamp(t: string | null | undefined): string {
  const ms = toMs(t);
  if (!Number.isFinite(ms)) return "—";
  const d = new Date(ms);
  const mon = d.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  return `${mon} ${d.getUTCDate()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

export function shortId(s: string, head = 6, tail = 4): string {
  if (s.length <= head + tail + 1) return s;
  return `${s.slice(0, head)}…${s.slice(-tail)}`;
}

/** "hedera:mainnet" → "mainnet" */
export function hederaNet(network: string | null | undefined): "mainnet" | "testnet" {
  return network && network.includes("testnet") ? "testnet" : "mainnet";
}

/** 0.0.x@s.n → 0.0.x-s-n */
export function mirrorTxId(txId: string): string {
  if (!txId.includes("@")) return txId;
  const [acct, ts] = txId.split("@") as [string, string];
  const [s, ns] = ts.split(".") as [string, string];
  return `${acct}-${s}-${ns}`;
}

export const hashscan = {
  tx: (net: string, txId: string) => `https://hashscan.io/${net}/transaction/${mirrorTxId(txId)}`,
  topic: (net: string, topic: string) => `https://hashscan.io/${net}/topic/${topic}`,
  account: (net: string, account: string) => `https://hashscan.io/${net}/account/${account}`,
};

export const basescan = (hash: string) => `https://basescan.org/tx/${hash}`;
export const etherscan = (hash: string) => `https://etherscan.io/tx/${hash}`;
export const ensApp = (name: string) => `https://app.ens.domains/${name}`;

export const ENS_PARENT = "going-concern.eth";

/** a tx reference on any chain the fleet touches, as a link */
export function txLink(net: string, chain: string, ref: string): string | null {
  if (!ref || ref === "unconfirmed") return null;
  if (chain.startsWith("hedera") && (ref.includes("@") || /^\d+\.\d+\.\d+-\d+-\d+$/.test(ref))) return hashscan.tx(net, ref);
  if (/^0x[0-9a-fA-F]{64}$/.test(ref)) return chain === "eip155:1" ? etherscan(ref) : basescan(ref);
  return null;
}

/** what a book category means, in plain words */
export function categoryLabel(c: string): string {
  const map: Record<string, string> = {
    "inference-sale": "Sale",
    "upstream-inference": "Upstream inference",
    "upstream-inference-demo": "Upstream inference (demo call)",
    "own-reasoning": "Paid price review",
    "seed-from-breeder": "Genesis seed",
    "seed-from-parent": "Seed from parent",
    "spawn-child": "Funded a child",
    "sweep-to-parent": "Estate to parent",
    "sweep-to-breeder-pool": "Estate to recycled pool",
    "estate-of-child": "Estate of a child",
    "lp-fees": "LP fees",
    "rebalance-gas": "Rebalance gas",
  };
  return map[c] ?? c.replace(/-/g, " ");
}

export function countdown(ms: number): string {
  if (!Number.isFinite(ms)) return "—";
  if (ms <= 0) return "due now";
  const s = Math.floor(ms / 1000);
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}
