import { createPublicClient, http, parseAbiItem, decodeEventLog, type Hex, type TransactionReceipt } from "viem";
import { base } from "viem/chains";
import type { BookEntry, CounterpartyClass } from "@going-concern/core";
import { decodeMessage } from "./messages.js";
import { MirrorNotFound, toMirrorTxId, type Mirror, type MirrorTx } from "./mirror.js";
import { tinybarToMicros } from "./prices.js";

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
/** entries younger than this may not be indexed yet: their revenue waits, their costs count */
const SETTLING_SECONDS = 120;

export interface BaseReader {
  getTransactionReceipt: (a: { hash: Hex }) => Promise<TransactionReceipt>;
}

/**
 * verified · mismatch (the chain says otherwise) · missing (no such transaction, old enough to be indexed)
 * · pending (too recent to judge) · error (a source failed: never used against the agent) · unverifiable
 */
export type Verdict = "verified" | "mismatch" | "missing" | "pending" | "error" | "unverifiable";

export interface CheckedEntry {
  seq: number;
  /** consensus timestamp of the HCS message: the only clock the audit trusts */
  at: string;
  entry: BookEntry;
  verdict: Verdict;
  why?: string;
  /** what the chain says, not what the entry says */
  chainUsdMicros?: bigint;
  /** derived from the transaction's actual senders, not from the entry */
  chainCounterparty?: string;
  chainClass?: CounterpartyClass;
  /** more than one account sent value in the transaction: never counted as an outside sale */
  multiSender?: boolean;
  duplicate?: boolean;
}

export interface Books {
  agent: string;
  accountId: string;
  entries: CheckedEntry[];
  /** USD micros. Revenue counts only when verified; costs count whenever claimed, verified or not */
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
  /** lookups that failed for reasons outside the agent's control: no decision should be taken against it */
  errors: number;
  externalPayers: string[];
}

export interface AuditOptions {
  agent: string;
  accountId: string;
  evm: string;
  topicId: string;
  baseRpc: string;
  /** the network's USDC token id: the only HTS token that counts as revenue */
  usdcTokenId: string;
  /** who is who: builder-controlled payers are demo or internal, fleet accounts internal, everyone else external */
  classify: (payer: string) => CounterpartyClass;
  since?: string;
  until?: string;
  /** injectable for tests; defaults to a public Base client */
  baseClient?: BaseReader;
}

/** final verdicts are cached per (chain, tx, agent, kind): a settled transaction never changes */
const verdictCache = new Map<string, Omit<CheckedEntry, "seq" | "at" | "entry">>();

/**
 * Rebuild an agent's books from public data only: its HCS topic for the claims,
 * the mirror node and Base for the proof of each claim, and the mirror node
 * again for every network fee the account paid. Nothing is read from the host's database.
 */
export async function rebuildBooks(mirror: Mirror, opts: AuditOptions): Promise<Books> {
  const msgs = await mirror.topicMessages(opts.topicId);
  const baseClient: BaseReader = opts.baseClient ?? createPublicClient({ chain: base, transport: http(opts.baseRpc) });
  const since = opts.since ? isoToHedera(opts.since) : null;
  const until = opts.until ? isoToHedera(opts.until) : null;
  const inWindow = (ts: string) => (!since || cmpTs(ts, since) >= 0) && (!until || cmpTs(ts, until) < 0);
  const nowSec = Date.now() / 1000;

  const entries: CheckedEntry[] = [];
  const seen = new Set<string>();
  for (const m of msgs) {
    const d = decodeMessage(m.message);
    if (!d || d.t !== "entry") continue;
    if (!inWindow(m.at)) continue;
    const e = d as unknown as BookEntry;
    // capital movements are not P&L; the no-top-up check reads them from the chain separately
    if (e.kind !== "revenue" && e.kind !== "cost") {
      entries.push({ seq: m.seq, at: m.at, entry: e, verdict: "unverifiable", why: "capital movement, not part of P&L" });
      continue;
    }
    const key = `${e.chain}|${toMirrorTxId(e.txRef)}|${e.kind}`;
    if (seen.has(key) && e.txRef !== "unconfirmed") {
      entries.push({ seq: m.seq, at: m.at, entry: e, verdict: "mismatch", why: "the same transaction was booked twice", duplicate: true });
      continue;
    }
    seen.add(key);
    const cacheKey = `${key}|${opts.accountId}`;
    const cached = verdictCache.get(cacheKey);
    if (cached) {
      entries.push({ seq: m.seq, at: m.at, entry: e, ...cached, chainClass: undefined });
      continue;
    }
    const age = nowSec - Number(m.at.split(".")[0]);
    const checked = await checkEntry(mirror, baseClient, opts, e, age);
    if (checked.verdict === "verified" || checked.verdict === "mismatch" || (checked.verdict === "missing" && age > 600)) verdictCache.set(cacheKey, checked);
    entries.push({ seq: m.seq, at: m.at, entry: e, ...checked });
  }

  let revenueExternal = 0n;
  let revenueDemo = 0n;
  let vendorCosts = 0n;
  let demoCosts = 0n;
  let demoSales = 0;
  let demoCostCount = 0;
  let unverified = 0;
  let errors = 0;
  const payers = new Set<string>();
  for (const c of entries) {
    const { kind, category } = c.entry;
    if (kind !== "revenue" && kind !== "cost") continue;
    if (c.verdict === "error") errors++;
    if (kind === "revenue") {
      // revenue counts only when the chain proves it, at the chain's value, from the chain's sender
      if (c.verdict !== "verified") {
        if (c.verdict !== "pending" && c.verdict !== "error") unverified++;
        continue;
      }
      const usd = c.chainUsdMicros ?? 0n;
      // the class is decided here, from the chain's sender, never cached and never taken from the entry
      c.chainClass = c.multiSender || !c.chainCounterparty ? "internal" : opts.classify(c.chainCounterparty);
      if (c.chainClass === "external") {
        revenueExternal += usd;
        if (c.chainCounterparty) payers.add(c.chainCounterparty);
      } else if (c.chainClass === "demo") {
        revenueDemo += usd;
        demoSales++;
      }
      continue;
    }
    // costs always count (conservative): an unproven cost is still a cost
    if (c.verdict !== "verified" && c.verdict !== "pending" && c.verdict !== "error") unverified++;
    const usd = c.chainUsdMicros ?? safeBig(c.entry.usdMicros);
    if (category.endsWith("-demo") && c.verdict === "verified") {
      demoCosts += usd;
      demoCostCount++;
    } else vendorCosts += usd;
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
    errors,
    externalPayers: [...payers],
  };
}

type Checked = Omit<CheckedEntry, "seq" | "at" | "entry">;

async function checkEntry(mirror: Mirror, baseClient: BaseReader, opts: AuditOptions, e: BookEntry, ageSec: number): Promise<Checked> {
  const young = ageSec < SETTLING_SECONDS;
  if (e.chain.startsWith("hedera:")) {
    if (!e.txRef.includes("@") && !/^\d+\.\d+\.\d+-\d+-\d+$/.test(e.txRef)) return { verdict: "unverifiable", why: "no hedera tx id" };
    let tx: MirrorTx | null;
    try {
      tx = await mirror.transaction(e.txRef);
    } catch (err) {
      return err instanceof MirrorNotFound ? { verdict: young ? "pending" : "missing" } : { verdict: "error", why: "mirror node unavailable" };
    }
    if (!tx) return young ? { verdict: "pending" } : { verdict: "missing", why: `${toMirrorTxId(e.txRef)} not on mirror node` };
    if (tx.result !== "SUCCESS") return { verdict: "mismatch", why: `tx result ${tx.result}` };

    // only USDC and HBAR are money here; any other token is worthless to the audit
    const isUsdc = e.asset.kind === "hts" && e.asset.tokenId === opts.usdcTokenId;
    const isHbar = e.asset.kind === "hbar";
    if (!isUsdc && !isHbar) return { verdict: "mismatch", why: "only USDC or HBAR count" };
    const moved = netMovement(tx, opts.accountId, isHbar ? null : opts.usdcTokenId);
    const expected = e.kind === "revenue" ? BigInt(e.amount) : -BigInt(e.amount);
    if (moved !== expected) return { verdict: "mismatch", why: `chain moved ${moved}, entry says ${expected}` };

    const senders = sendersOf(tx, opts.accountId, isHbar ? null : opts.usdcTokenId);
    const payer = senders[0] ?? "unknown";
    let usd: bigint;
    if (isUsdc) usd = BigInt(e.amount);
    else {
      try {
        const rate = await mirror.hbarUsd(tx.consensus_timestamp);
        usd = BigInt(Math.floor((Number(e.amount) * rate) / 100));
      } catch {
        return { verdict: "error", why: "exchange rate unavailable" };
      }
    }
    return { verdict: "verified", chainUsdMicros: usd, chainCounterparty: payer, multiSender: senders.length !== 1 };
  }
  if (e.chain === "eip155:8453") {
    if (!/^0x[0-9a-fA-F]{64}$/.test(e.txRef)) return young ? { verdict: "pending" } : { verdict: "unverifiable", why: "no base tx hash" };
    let r: TransactionReceipt;
    try {
      r = await baseClient.getTransactionReceipt({ hash: e.txRef as Hex });
    } catch (err) {
      const msg = String((err as { name?: string; shortMessage?: string })?.name ?? "");
      return msg.includes("NotFound") ? { verdict: young ? "pending" : "missing" } : { verdict: "error", why: "base rpc unavailable" };
    }
    if (r.status !== "success") return { verdict: "mismatch", why: "base tx reverted" };
    const me = opts.evm.toLowerCase();
    for (const log of r.logs) {
      if (log.address.toLowerCase() !== BASE_USDC) continue;
      try {
        const ev = decodeEventLog({ abi: [TRANSFER], data: log.data, topics: log.topics });
        const from = (ev.args.from as string).toLowerCase();
        const to = (ev.args.to as string).toLowerCase();
        const value = ev.args.value as bigint;
        if (value !== BigInt(e.amount)) continue;
        if (e.kind === "cost" && from === me) return { verdict: "verified", chainUsdMicros: value, chainCounterparty: to };
        if (e.kind === "revenue" && to === me) return { verdict: "verified", chainUsdMicros: value, chainCounterparty: from };
      } catch {
        /* not a Transfer */
      }
    }
    return { verdict: "mismatch", why: `no matching USDC transfer ${e.kind === "cost" ? "from" : "to"} the agent in that tx` };
  }
  return { verdict: "unverifiable", why: `chain ${e.chain} not checked` };
}

/** net change of the account's balance in one asset, excluding the fee it paid (fees are counted separately) */
function netMovement(tx: MirrorTx, accountId: string, tokenId: string | null): bigint {
  let sum = 0n;
  if (tokenId === null) {
    for (const t of tx.transfers) if (t.account === accountId) sum += BigInt(t.amount);
    if (tx.transaction_id.split("-")[0] === accountId) sum += BigInt(tx.charged_tx_fee);
    return sum;
  }
  for (const t of tx.token_transfers ?? []) if (t.account === accountId && t.token_id === tokenId) sum += BigInt(t.amount);
  return sum;
}

/** accounts that sent value of this asset in the transaction (fee movements to nodes and 0.0.98 excluded) */
function sendersOf(tx: MirrorTx, accountId: string, tokenId: string | null): string[] {
  const feePayer = tx.transaction_id.split("-")[0];
  if (tokenId !== null) {
    return [...new Set((tx.token_transfers ?? []).filter((t) => t.token_id === tokenId && t.amount < 0 && t.account !== accountId).map((t) => t.account))];
  }
  // for HBAR the fee payer's debit includes the fee: only count it if it also sent value beyond the fee
  const out: string[] = [];
  for (const t of tx.transfers) {
    if (t.amount >= 0 || t.account === accountId) continue;
    if (t.account === feePayer && -t.amount <= tx.charged_tx_fee) continue;
    out.push(t.account);
  }
  return [...new Set(out)];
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

/** compare two "seconds.nanos" consensus timestamps */
function cmpTs(a: string, b: string): number {
  const [as, an = "0"] = a.split(".");
  const [bs, bn = "0"] = b.split(".");
  const d = Number(as) - Number(bs);
  return d !== 0 ? d : Number(an.padEnd(9, "0")) - Number(bn.padEnd(9, "0"));
}

function safeBig(s: string): bigint {
  try {
    return BigInt(s);
  } catch {
    return 0n;
  }
}
