import { createPublicClient, http, parseAbiItem, decodeEventLog, type Hex, type TransactionReceipt } from "viem";
import { base } from "viem/chains";
import type { BookEntry } from "@going-concern/core";
import { decodeMessage } from "./messages.js";
import { toMirrorTxId, type Mirror, type MirrorTx } from "./mirror.js";
import { tinybarToMicros } from "./prices.js";

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

export interface BaseReader {
  getTransactionReceipt: (a: { hash: Hex }) => Promise<TransactionReceipt>;
}

export type Verdict = "verified" | "mismatch" | "missing" | "unverifiable";

export interface CheckedEntry {
  seq: number;
  at: string;
  entry: BookEntry;
  verdict: Verdict;
  why?: string;
}

export interface Books {
  agent: string;
  accountId: string;
  entries: CheckedEntry[];
  /** USD micros, only verified entries count */
  revenueExternal: bigint;
  revenueDemo: bigint;
  vendorCosts: bigint;
  /** upstream cost of answering builder-funded demo calls: kept out of the operating result, like demo revenue */
  demoCosts: bigint;
  /** every fee the agent's account paid on Hedera, read from the mirror node, not from its own reports */
  networkFeesTinybar: bigint;
  networkFees: bigint;
  operatingProfit: bigint;
  unverified: number;
  externalPayers: string[];
}

/**
 * Rebuild an agent's books from public data only: its HCS topic for the claims,
 * the mirror node and Base for the proof of each claim, and the mirror node
 * again for every network fee the account paid. Nothing is read from the host's database.
 */
export async function rebuildBooks(
  mirror: Mirror,
  opts: {
    agent: string;
    accountId: string;
    evm: string;
    topicId: string;
    baseRpc: string;
    since?: string;
    until?: string;
    /** injectable for tests; defaults to a public Base client */
    baseClient?: BaseReader;
  },
): Promise<Books> {
  const msgs = await mirror.topicMessages(opts.topicId);
  const baseClient: BaseReader = opts.baseClient ?? createPublicClient({ chain: base, transport: http(opts.baseRpc) });
  const inWindow = (ts: string) =>
    (!opts.since || ts >= opts.since) && (!opts.until || ts < opts.until);

  const entries: CheckedEntry[] = [];
  for (const m of msgs) {
    const d = decodeMessage(m.message);
    if (!d || d.t !== "entry") continue;
    const e = d as unknown as BookEntry;
    if (!inWindow(e.at)) continue;
    // capital movements are not P&L; the no-top-up check reads them from the chain separately
    if (e.kind !== "revenue" && e.kind !== "cost") {
      entries.push({ seq: m.seq, at: m.at, entry: e, verdict: "unverifiable", why: "capital movement, not part of P&L" });
      continue;
    }
    const checked = await checkEntry(mirror, baseClient, opts, e);
    entries.push({ seq: m.seq, at: m.at, entry: e, ...checked });
  }

  let revenueExternal = 0n;
  let revenueDemo = 0n;
  let vendorCosts = 0n;
  let demoCosts = 0n;
  let demoSales = 0;
  let demoCostCount = 0;
  let unverified = 0;
  const payers = new Set<string>();
  for (const c of entries) {
    if (c.entry.kind !== "revenue" && c.entry.kind !== "cost") continue;
    if (c.verdict !== "verified") {
      unverified++;
      continue;
    }
    const usd = BigInt(c.entry.usdMicros);
    if (c.entry.kind === "revenue" && c.entry.counterpartyClass === "external") {
      revenueExternal += usd;
      payers.add(c.entry.counterparty);
    } else if (c.entry.kind === "revenue" && c.entry.counterpartyClass === "demo") {
      revenueDemo += usd;
      demoSales++;
    } else if (c.entry.kind === "cost" && c.entry.category.endsWith("-demo")) {
      demoCosts += usd;
      demoCostCount++;
    } else if (c.entry.kind === "cost" && c.entry.counterpartyClass === "vendor") vendorCosts += usd;
  }

  // a demo cost must be matched by a verified, builder-paid demo sale: never more of them than demo sales,
  // never more in total than demo revenue. Anything beyond that is an ordinary operating cost.
  if (demoCostCount > demoSales && demoCostCount > 0) {
    const excess = (demoCosts * BigInt(demoCostCount - demoSales)) / BigInt(demoCostCount);
    demoCosts -= excess;
    vendorCosts += excess;
  }
  if (demoCosts > revenueDemo) {
    vendorCosts += demoCosts - revenueDemo;
    demoCosts = revenueDemo;
  }
  const networkFeesTinybar = await feesPaidBy(mirror, opts.accountId, opts.since, opts.until);
  const networkFees = await tinybarToMicros(networkFeesTinybar);
  return {
    agent: opts.agent,
    accountId: opts.accountId,
    entries,
    revenueExternal,
    revenueDemo,
    vendorCosts,
    demoCosts,
    networkFeesTinybar,
    networkFees,
    operatingProfit: revenueExternal - vendorCosts - networkFees,
    unverified,
    externalPayers: [...payers],
  };
}

async function checkEntry(
  mirror: Mirror,
  baseClient: BaseReader,
  opts: { accountId: string; evm: string },
  e: BookEntry,
): Promise<{ verdict: Verdict; why?: string }> {
  if (e.chain.startsWith("hedera:")) {
    if (!e.txRef.includes("@") && !/^\d+\.\d+\.\d+-\d+-\d+$/.test(e.txRef)) return { verdict: "unverifiable", why: "no hedera tx id" };
    const tx = await mirror.transaction(e.txRef);
    if (!tx) return { verdict: "missing", why: `${toMirrorTxId(e.txRef)} not on mirror node` };
    if (tx.result !== "SUCCESS") return { verdict: "mismatch", why: `tx result ${tx.result}` };
    const moved = netMovement(tx, opts.accountId, e);
    const expected = e.kind === "revenue" || e.kind === "capital-in" ? BigInt(e.amount) : -BigInt(e.amount);
    return moved === expected ? { verdict: "verified" } : { verdict: "mismatch", why: `chain moved ${moved}, entry says ${expected}` };
  }
  if (e.chain === "eip155:8453") {
    if (!/^0x[0-9a-fA-F]{64}$/.test(e.txRef)) return { verdict: "unverifiable", why: "no base tx hash" };
    try {
      const r = await baseClient.getTransactionReceipt({ hash: e.txRef as Hex });
      if (r.status !== "success") return { verdict: "mismatch", why: "base tx reverted" };
      for (const log of r.logs) {
        if (log.address.toLowerCase() !== BASE_USDC) continue;
        try {
          const ev = decodeEventLog({ abi: [TRANSFER], data: log.data, topics: log.topics });
          const from = (ev.args.from as string).toLowerCase();
          if (from === opts.evm.toLowerCase() && (ev.args.value as bigint) === BigInt(e.amount)) return { verdict: "verified" };
        } catch {
          /* not a Transfer */
        }
      }
      return { verdict: "mismatch", why: "no matching USDC transfer from the agent in that tx" };
    } catch {
      return { verdict: "missing", why: "base tx not found" };
    }
  }
  return { verdict: "unverifiable", why: `chain ${e.chain} not checked` };
}

function netMovement(tx: MirrorTx, accountId: string, e: BookEntry): bigint {
  if (e.asset.kind === "hbar") {
    // exclude the fee the account itself paid: fees are counted separately from the mirror
    let sum = 0n;
    for (const t of tx.transfers) if (t.account === accountId) sum += BigInt(t.amount);
    const payer = tx.transaction_id.split("-")[0];
    if (payer === accountId) sum += BigInt(tx.charged_tx_fee);
    return sum;
  }
  if (e.asset.kind === "hts") {
    let sum = 0n;
    for (const t of tx.token_transfers ?? []) if (t.account === accountId && t.token_id === (e.asset as { tokenId: string }).tokenId) sum += BigInt(t.amount);
    return sum;
  }
  return 0n;
}

/** Sum of charged_tx_fee over every transaction the account paid for, in the window. */
export async function feesPaidBy(mirror: Mirror, accountId: string, since?: string, until?: string): Promise<bigint> {
  let total = 0n;
  const q = [`account.id=${accountId}`, "limit=100", "order=asc"];
  if (since) q.push(`timestamp=gte:${isoToHedera(since)}`);
  if (until) q.push(`timestamp=lt:${isoToHedera(until)}`);
  let next: string | null = `/api/v1/transactions?${q.join("&")}`;
  while (next) {
    const r: { transactions: MirrorTx[]; links: { next: string | null } } = await mirror.get(next);
    for (const tx of r.transactions) {
      if (tx.transaction_id.split("-")[0] === accountId) total += BigInt(tx.charged_tx_fee);
    }
    next = r.links.next;
  }
  return total;
}

export function isoToHedera(iso: string): string {
  const ms = Date.parse(iso);
  return `${Math.floor(ms / 1000)}.${String((ms % 1000) * 1_000_000).padStart(9, "0")}`;
}
