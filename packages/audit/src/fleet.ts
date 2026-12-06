import { decodeMessage } from "./messages.js";
import type { Mirror, MirrorTx } from "./mirror.js";
import { isoToHedera } from "./books.js";

export interface FleetMember {
  label: string;
  generation: number;
  parent: string | null;
  species: string;
  account: string;
  evm: string;
  books: string;
  bornAt: string;
  diedAt: string | null;
  cause: string | null;
  genome: unknown;
}

export interface FleetHistory {
  breeder: string;
  /** accounts the breeder declared as builder-controlled (its own wallets, the demo buyer): never outside revenue */
  builderAccounts: string[];
  demoAccounts: string[];
  genesisAt: string | null;
  members: FleetMember[];
  epochs: { epoch: number; at: string; actions: unknown }[];
}

/**
 * Everything about the fleet that matters is announced on its public topic:
 * births (with account, books topic and genome), deaths and epoch reports.
 * The breeder is whoever pays for those announcements.
 */
export async function readFleet(mirror: Mirror, fleetTopic: string): Promise<FleetHistory> {
  const msgs = await mirror.topicMessages(fleetTopic);
  const members = new Map<string, FleetMember>();
  const epochs: FleetHistory["epochs"] = [];
  let genesisAt: string | null = null;
  let breeder = "";
  const builderAccounts = new Set<string>();
  const demoAccounts = new Set<string>();
  for (const m of msgs) {
    const d = decodeMessage(m.message) as Record<string, unknown> | null;
    if (!d) continue;
    if (!breeder) breeder = m.payer;
    if (d.t === "birth") {
      const label = String(d.label);
      if (!genesisAt) genesisAt = String(d.at);
      members.set(label, {
        label,
        generation: Number(d.generation),
        parent: (d.parent as string | null) ?? null,
        species: String(d.species),
        account: String(d.account),
        evm: String(d.evm ?? ""),
        books: String(d.books),
        bornAt: String(d.at),
        diedAt: null,
        cause: null,
        genome: d.genome,
      });
    } else if (d.t === "death") {
      const mem = members.get(String(d.label));
      if (mem) {
        mem.diedAt = String(d.at);
        mem.cause = String(d.cause);
      }
    } else if (d.t === "builder-accounts" && m.payer === breeder) {
      for (const a of (d.builder as string[] | undefined) ?? []) builderAccounts.add(a);
      for (const a of (d.demo as string[] | undefined) ?? []) demoAccounts.add(a);
    } else if (d.t === "epoch") {
      epochs.push({ epoch: Number(d.epoch), at: String(d.at), actions: d.actions });
    }
  }
  return { breeder, builderAccounts: [...builderAccounts], demoAccounts: [...demoAccounts], genesisAt, members: [...members.values()], epochs };
}

export interface Inflow {
  account: string;
  from: string;
  tx: string;
  at: string;
  asset: string;
  amount: string;
}

/**
 * Unsolicited dust. Spam accounts send 1 tinybar to freshly created Hedera accounts (it happened to this
 * fleet within minutes of genesis). An inflow this small cannot fund anything, so it is reported on its own
 * line instead of as a top-up; past the total cap every such inflow counts as a top-up again.
 */
export const DUST = { hbarTinybar: 10_000n, usdcMicros: 10n, totalHbarTinybar: 1_000_000n, totalUsdcMicros: 100n };

export function splitDust(inflows: Inflow[]): { material: Inflow[]; dust: Inflow[] } {
  const isHbar = (x: Inflow) => x.asset === "HBAR";
  const small = inflows.filter((x) => BigInt(x.amount) <= (isHbar(x) ? DUST.hbarTinybar : DUST.usdcMicros));
  const sum = (xs: Inflow[]) => xs.reduce((a, x) => a + BigInt(x.amount), 0n);
  const withinCap =
    sum(small.filter(isHbar)) <= DUST.totalHbarTinybar && sum(small.filter((x) => !isHbar(x))) <= DUST.totalUsdcMicros;
  if (!withinCap) return { material: inflows, dust: [] };
  return { material: inflows.filter((x) => !small.includes(x)), dust: small };
}

/**
 * "Seeded once, never topped up": after genesis, money may enter a fleet
 * account only from (a) another fleet account (a parent funding a child, an
 * estate going to an heir) or (b) a payment the receiving agent booked as
 * revenue. Anything else is a top-up, and it is listed here.
 */
export async function findTopUps(
  mirror: Mirror,
  history: FleetHistory,
  bookedRevenueTxs: Set<string>,
  facilitatorFeePayers: Set<string>,
  dexContracts: Set<string> = new Set(),
  /** only USDC is money among tokens; an airdropped junk token is nobody's top-up */
  usdcTokenId?: string,
): Promise<Inflow[]> {
  if (!history.genesisAt) return [];
  const fleetAccounts = new Set([history.breeder, ...history.members.map((m) => m.account)]);
  const out: Inflow[] = [];
  // a DEX paying an agent back (liquidity, fees, swap output) is not a top-up, but only from the
  // explicitly listed DEX contracts, and only inside a transaction the fleet account itself sent
  const outsiders = (senders: string[], payer: string, acct: string) =>
    senders.filter((s) => !fleetAccounts.has(s) && !(payer === acct && dexContracts.has(s)));
  // the breeder's own seed transactions happen at genesis; start a minute after the first birth
  const from = isoToHedera(new Date(Date.parse(history.genesisAt) + 60_000).toISOString());
  for (const acct of fleetAccounts) {
    let next: string | null = `/api/v1/transactions?account.id=${acct}&timestamp=gte:${from}&limit=100&order=asc`;
    while (next) {
      const r: { transactions: MirrorTx[]; links: { next: string | null } } = await mirror.get(next);
      for (const tx of r.transactions) {
        if (tx.result !== "SUCCESS") continue;
        const mirrorId = tx.transaction_id;
        const booked = bookedRevenueTxs.has(mirrorId);
        for (const t of tx.transfers) {
          if (t.account !== acct || t.amount <= 0) continue;
          // who actually sent value: not system accounts (staking rewards come from 0.0.800), not a facilitator paying the fee
          const senders = tx.transfers
            .filter((x) => x.amount < 0 && x.account !== acct && !isSystemAccount(x.account) && !facilitatorFeePayers.has(x.account))
            .map((x) => x.account);
          if (booked || senders.length === 0) continue;
          const ext = outsiders(senders, mirrorId.split("-")[0]!, acct);
          if (ext.length === 0) continue;
          out.push({ account: acct, from: ext.join(","), tx: mirrorId, at: tx.consensus_timestamp, asset: "HBAR", amount: String(t.amount) });
        }
        for (const t of tx.token_transfers ?? []) {
          if (t.account !== acct || t.amount <= 0) continue;
          if (usdcTokenId && t.token_id !== usdcTokenId) continue;
          const senders = (tx.token_transfers ?? []).filter((x) => x.token_id === t.token_id && x.amount < 0).map((x) => x.account);
          if (booked) continue;
          const ext = outsiders(senders, mirrorId.split("-")[0]!, acct);
          if (ext.length === 0) continue;
          out.push({ account: acct, from: ext.join(","), tx: mirrorId, at: tx.consensus_timestamp, asset: t.token_id, amount: String(t.amount) });
        }
      }
      next = r.links.next;
    }
  }
  return out;
}

function isSystemAccount(id: string): boolean {
  const n = Number(id.split(".")[2]);
  return n > 0 && n <= 1000;
}

/** SaucerSwap V2 contracts a maker legitimately receives from (pool, position manager, router, WHBAR). */
export const SAUCERSWAP_V2: Record<"mainnet" | "testnet", string[]> = {
  mainnet: ["0.0.3964804", "0.0.4053945", "0.0.3949434", "0.0.1456985", "0.0.5808826"],
  testnet: ["0.0.9283328", "0.0.1308184", "0.0.1414040", "0.0.15057", "0.0.5286055"],
};

/** classify a payer the way the audit does: fleet and builder accounts are never outside revenue */
export function classifierFor(history: FleetHistory): (payer: string) => "external" | "internal" | "demo" {
  const fleet = new Set([history.breeder, ...history.members.map((m) => m.account), ...history.members.map((m) => m.evm.toLowerCase())]);
  const builder = new Set(history.builderAccounts);
  const demo = new Set(history.demoAccounts);
  return (payer) => (demo.has(payer) ? "demo" : builder.has(payer) || fleet.has(payer) || fleet.has(payer.toLowerCase()) ? "internal" : "external");
}

/**
 * Where did a payer's money come from? Every account that credited it, in any
 * transaction up to and including its LAST payment the audit counted as revenue.
 * A "customer" funded by the fleet's own wallets is not a customer. The result is
 * conclusive only if every one of those revenue payments was found in the scan.
 */
export async function payerProvenance(
  mirror: Mirror,
  payer: string,
  controlled: Set<string>,
  revenueTxs: Set<string>,
  maxPages = 20,
): Promise<{ payer: string; fundedBy: string[]; builderFunded: boolean; conclusive: boolean }> {
  const funders = new Set<string>();
  const seen = new Set<string>();
  let next: string | null = `/api/v1/transactions?account.id=${payer}&order=asc&limit=100`;
  let pages = 0;
  while (next && seen.size < revenueTxs.size) {
    if (pages++ >= maxPages) break;
    const r: { transactions: MirrorTx[]; links: { next: string | null } } = await mirror.get(next);
    for (const tx of r.transactions) {
      if (tx.result !== "SUCCESS") continue;
      const all = [...tx.transfers, ...(tx.token_transfers ?? [])];
      if (all.some((t) => t.account === payer && t.amount > 0)) {
        for (const t of all) if (t.amount < 0 && t.account !== payer && Number(t.account.split(".")[2]) > 1000) funders.add(t.account);
      }
      if (revenueTxs.has(tx.transaction_id)) seen.add(tx.transaction_id);
      if (seen.size === revenueTxs.size) break;
    }
    next = r.links.next;
  }
  const fundedBy = [...funders];
  return { payer, fundedBy, builderFunded: fundedBy.some((f) => controlled.has(f)), conclusive: seen.size === revenueTxs.size };
}
