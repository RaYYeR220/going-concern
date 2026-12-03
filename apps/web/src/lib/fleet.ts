/** Facts derived from the host's own responses. Nothing here invents a number. */
import { micros, toMs } from "./format";
import type { EpochRow, FeedBody, FeedRow, Fleet, FleetAgent, Standing } from "./types";

export type Birth = Extract<FeedBody, { t: "birth" }>;
export type Death = Extract<FeedBody, { t: "death" }>;

export function bodies(feed: FeedRow[]): { seq: number; at: string; body: FeedBody }[] {
  const out: { seq: number; at: string; body: FeedBody }[] = [];
  for (const f of feed) {
    let b: unknown = f.body;
    if (typeof b === "string") {
      try {
        b = JSON.parse(b);
      } catch {
        continue;
      }
    }
    if (b && typeof b === "object" && typeof (b as { t?: unknown }).t === "string") out.push({ seq: f.seq, at: f.at, body: b as FeedBody });
  }
  return out;
}

export const births = (feed: FeedRow[]) => bodies(feed).filter((b): b is { seq: number; at: string; body: Birth } => b.body.t === "birth");
export const deaths = (feed: FeedRow[]) => bodies(feed).filter((b): b is { seq: number; at: string; body: Death } => b.body.t === "death");

export function birthOf(feed: FeedRow[], label: string) {
  return births(feed).find((b) => b.body.label === label) ?? null;
}

export function deathOf(feed: FeedRow[], label: string) {
  return deaths(feed).find((b) => b.body.label === label) ?? null;
}

/** what the fleet was seeded with at genesis: the gen-0 birth notices, summed */
export function genesisSeedMicros(feed: FeedRow[]): number | null {
  const g = births(feed).filter((b) => !b.body.parent && b.body.seedUsdMicros !== undefined);
  if (!g.length) return null;
  return g.reduce((s, b) => s + micros(b.body.seedUsdMicros), 0);
}

/** each agent's most recent standing in an audit report */
export function lastStandings(epochs: EpochRow[]): Map<string, { standing: Standing; epoch: number }> {
  const m = new Map<string, { standing: Standing; epoch: number }>();
  for (const e of [...epochs].sort((a, b) => a.n - b.n)) for (const s of e.report?.standings ?? []) m.set(s.label, { standing: s, epoch: e.n });
  return m;
}

/** outside revenue the audits have verified, over every agent that ever lived */
export function outsideRevenueMicros(epochs: EpochRow[]): number | null {
  if (!epochs.length) return null;
  let sum = 0;
  for (const { standing } of lastStandings(epochs).values()) sum += micros(standing.lifetime?.revenueExternal);
  return sum;
}

export function externalPayers(epochs: EpochRow[]): number {
  const s = new Set<string>();
  for (const { standing } of lastStandings(epochs).values()) for (const p of standing.lifetime?.externalPayers ?? []) s.add(p);
  return s.size;
}

export function labelForAccount(fleet: Fleet, account: string | null | undefined): string | null {
  if (!account) return null;
  return fleet.agents.find((a) => a.accountId === account)?.label ?? null;
}

export function nextAuditAt(fleet: Fleet): string | null {
  const base = fleet.lastEpochAt ?? fleet.genesisAt;
  if (!base) return null;
  return new Date(toMs(base) + fleet.epochHours * 3_600_000).toISOString();
}

export function isLiving(a: FleetAgent) {
  return a.status === "alive" || a.status === "pending" || a.status === "dying";
}

export interface FleetStats {
  alive: number;
  born: number;
  woundDown: number;
  outsideRevenueMicros: number | null;
  toppedUpMicros: number | null;
  genesisSeedMicros: number | null;
  payers: number;
  epochs: number;
}

export function fleetStats(fleet: Fleet, epochs: EpochRow[], feed: FeedRow[]): FleetStats {
  const t = fleet.toppedUpMicros;
  return {
    alive: fleet.agents.filter((a) => a.status === "alive").length,
    born: fleet.agents.length,
    woundDown: fleet.agents.filter((a) => a.status === "dead").length,
    outsideRevenueMicros: outsideRevenueMicros(epochs),
    toppedUpMicros: t === undefined || t === null ? null : micros(t),
    genesisSeedMicros: genesisSeedMicros(feed),
    payers: externalPayers(epochs),
    epochs: epochs.length,
  };
}

/** the merchant a visitor should hire first: alive, best lifetime result */
export function bestMerchant(fleet: Fleet, epochs: EpochRow[]): FleetAgent | null {
  const st = lastStandings(epochs);
  const ms = fleet.agents.filter((a) => a.status === "alive" && a.species === "merchant");
  ms.sort((a, b) => micros(st.get(b.label)?.standing.lifetime.operatingProfit) - micros(st.get(a.label)?.standing.lifetime.operatingProfit));
  return ms[0] ?? null;
}

/** "g0-alder has the best lifetime books ... surplus ... is $0.99, under the $1.00 a child needs" → "surplus $0.99 < $1.00" */
export function shortRefusal(s: string): string {
  let m = s.match(/surplus after a? ?\d+% reserve is (\$[\d.]+), under the (\$[\d.]+)/);
  if (m) return `surplus ${m[1]} < ${m[2]}`;
  m = s.match(/holds (\$[\d.]+) of HBAR, under the (\$[\d.]+)/);
  if (m) return `HBAR ${m[1]} < ${m[2]}`;
  return s;
}
