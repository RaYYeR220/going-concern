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
    } else if (d.t === "epoch") {
      epochs.push({ epoch: Number(d.epoch), at: String(d.at), actions: d.actions });
    }
  }
  return { breeder, genesisAt, members: [...members.values()], epochs };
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
