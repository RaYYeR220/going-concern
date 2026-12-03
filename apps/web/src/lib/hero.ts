/**
 * The landing object's script: who held what at the start, every sale and cost in
 * one or two audit windows, and what each audit did. Built on the server from the
 * host's responses (or the sample run), so the browser only receives the replay.
 */
import { getAgents, sampleSnapshot, type Snapshot } from "./api";
import { birthOf, deathOf, labelForAccount, nextAuditAt, shortRefusal } from "./fleet";
import { micros, toMs } from "./format";
import type { AgentDetail, EpochRow, Source } from "./types";

export const POOL = "__pool";

export interface HeroCluster {
  label: string;
  kind: "merchant" | "maker" | "pool";
  generation: number;
  parent: string | null;
  /** equity when the replay starts; null for agents born during it */
  startMicros: number | null;
  /** the most it holds at any point of the replay (sizes the layout) */
  maxMicros: number;
}

export interface HeroEvent {
  /** position inside the window, 0..1 */
  f: number;
  agent: string;
  dir: "in" | "out";
  micros: number;
  payer: string;
  demo: boolean;
}

export interface HeroAudit {
  epoch: number;
  at: string;
  standings: Record<string, number>;
  deaths: { label: string; heir: string; cause: string }[];
  births: { label: string; parent: string; seed: number }[];
  noBirth: { who: string; text: string } | null;
}

export interface HeroWindow {
  epoch: number | null;
  since: string;
  until: string;
  events: HeroEvent[];
  audit: HeroAudit | null;
  /** equities to settle on when the window ends without an audit */
  end: Record<string, number> | null;
}

export interface HeroModel {
  source: Source;
  /** why the hero shows sample data while the rest of the page is live */
  sampleReason: string | null;
  intro: { kind: "genesis" | "audit"; at: string; totalMicros: number };
  clusters: HeroCluster[];
  windows: HeroWindow[];
  nextAuditAt: string | null;
}

const MIN_LIVE_EVENTS = 12;

export async function buildHero(snap: Snapshot): Promise<HeroModel> {
  if (snap.source === "live") {
    const live = await fromSnapshot(snap, null).catch(() => null);
    const events = live ? live.windows.reduce((s, w) => s + w.events.length, 0) : 0;
    const audits = live ? live.windows.filter((w) => w.audit).length : 0;
    if (live && live.clusters.length && (events >= MIN_LIVE_EVENTS || (audits > 0 && events > 0))) return live;
    const fallback = await fromSnapshot(sampleSnapshot(), [1, 2]);
    return { ...fallback, sampleReason: "The live fleet has too little history to replay yet. This is a sample run of the same rules." };
  }
  return fromSnapshot(snap, [1, 2]);
}

async function fromSnapshot(snap: Snapshot, pick: number[] | null): Promise<HeroModel> {
  const { fleet, feed } = snap;
  const epochs = [...snap.epochs].sort((a, b) => a.n - b.n);
  let chosen: EpochRow[] = pick ? epochs.filter((e) => pick.includes(e.n)) : epochs.slice(-2);
  if (chosen.length === 2 && chosen[1]!.n !== chosen[0]!.n + 1) chosen = chosen.slice(-1);

  const windows: { since: string; until: string; epoch: EpochRow | null }[] = chosen.length
    ? chosen.map((e) => ({ since: e.report.since, until: e.report.at, epoch: e }))
    : [{ since: fleet.lastEpochAt ?? fleet.genesisAt ?? snap.now, until: snap.now, epoch: null }];

  const t0 = toMs(windows[0]!.since);
  const prev = chosen.length ? epochs.find((e) => e.n === chosen[0]!.n - 1) ?? null : null;
  const bornBy = (label: string) => {
    const a = fleet.agents.find((x) => x.label === label);
    return a ? toMs(a.bornAt) : NaN;
  };

  // who is alive when the replay starts, and with how much
  const start = new Map<string, number>();
  for (const a of fleet.agents) {
    const born = toMs(a.bornAt);
    const died = a.diedAt ? toMs(a.diedAt) : Infinity;
    if (!(born <= t0 + 60_000) || !(died > t0)) continue;
    const st = prev?.report.standings.find((s) => s.label === a.label);
    const seed = birthOf(feed, a.label)?.body.seedUsdMicros;
    const eq = st ? micros(st.equityMicros) : seed !== undefined ? micros(seed) : micros(a.equityMicros);
    if (eq > 0) start.set(a.label, eq);
  }

  // book entries of everyone who appears in the windows
  const labels = new Set<string>(start.keys());
  for (const w of windows) {
    for (const act of w.epoch?.report.actions ?? []) labels.add(act.label);
    for (const s of w.epoch?.report.standings ?? []) labels.add(s.label);
  }
  if (!chosen.length) for (const a of fleet.agents) if (a.status === "alive") labels.add(a.label);
  const details: Record<string, AgentDetail> = await getAgents([...labels], snap.source);

  const out: HeroWindow[] = [];
  const running = new Map(start);
  const peak = new Map(start);
  const bump = (l: string, v: number) => peak.set(l, Math.max(peak.get(l) ?? 0, v));
  let pool = 0;

  for (const w of windows) {
    const a = toMs(w.since), b = toMs(w.until), span = Math.max(1, b - a);
    const events: HeroEvent[] = [];
    for (const l of labels) {
      for (const row of details[l]?.entries ?? []) {
        const e = row.entry;
        if (e.kind !== "revenue" && e.kind !== "cost") continue;
        const t = toMs(e.at);
        if (!(t > a && t <= b)) continue;
        const m = micros(e.usdMicros);
        if (m <= 0) continue;
        events.push({ f: (t - a) / span, agent: l, dir: e.kind === "revenue" ? "in" : "out", micros: m, payer: e.counterparty, demo: e.counterpartyClass === "demo" });
        const next = (running.get(l) ?? 0) + (e.kind === "revenue" ? m : -m);
        running.set(l, next);
        bump(l, next);
      }
    }
    events.sort((x, y) => x.f - y.f);

    let audit: HeroAudit | null = null;
    if (w.epoch) {
      const r = w.epoch.report;
      const standings: Record<string, number> = {};
      for (const s of r.standings) {
        standings[s.label] = micros(s.equityMicros);
        running.set(s.label, standings[s.label]!);
        bump(s.label, standings[s.label]!);
      }
      const deathsHere = r.actions.filter((x) => x.kind === "death").map((x) => {
        const d = deathOf(feed, x.label);
        const heir = labelForAccount(fleet, d?.body.heir) ?? POOL;
        const ag = fleet.agents.find((y) => y.label === x.label);
        const estate = running.get(x.label) ?? 0;
        if (heir === POOL) pool += estate;
        else {
          running.set(heir, (running.get(heir) ?? 0) + estate);
          bump(heir, running.get(heir)!);
        }
        running.set(x.label, 0);
        return { label: x.label, heir, cause: ag?.causeOfDeath ?? d?.body.cause ?? x.why };
      });
      const birthsHere = r.actions.filter((x) => x.kind === "birth").map((x) => {
        const ag = fleet.agents.find((y) => y.label === x.label);
        const fb = birthOf(feed, x.label);
        const parent = ag?.parent ?? fb?.body.parent ?? "";
        const seedEntry = details[x.label]?.entries.find((e) => e.entry.kind === "capital-in");
        const seed = fb?.body.seedUsdMicros !== undefined ? micros(fb.body.seedUsdMicros) : seedEntry ? micros(seedEntry.entry.usdMicros) : 0;
        running.set(parent, (running.get(parent) ?? 0) - seed);
        running.set(x.label, seed);
        bump(x.label, seed);
        labels.add(x.label);
        return { label: x.label, parent, seed };
      }).filter((x) => x.parent && x.seed > 0);
      const nb = r.noBirth ? { who: r.noBirth.split(" ")[0] ?? "", text: shortRefusal(r.noBirth) } : null;
      audit = { epoch: r.epoch, at: r.at, standings, deaths: deathsHere, births: birthsHere, noBirth: nb && running.has(nb.who) ? nb : null };
    }

    let end: Record<string, number> | null = null;
    if (!w.epoch) {
      end = {};
      for (const ag of fleet.agents) if (ag.status === "alive" && ag.equityMicros) end[ag.label] = micros(ag.equityMicros);
      for (const [l, v] of Object.entries(end)) bump(l, v);
    }
    out.push({ epoch: w.epoch?.n ?? null, since: w.since, until: w.until, events, audit, end });
  }

  const clusters: HeroCluster[] = [];
  const order = [...peak.keys()].sort((x, y) => (bornBy(x) || 0) - (bornBy(y) || 0));
  for (const l of order) {
    const ag = fleet.agents.find((y) => y.label === l);
    if (!ag) continue;
    clusters.push({
      label: l,
      kind: ag.species,
      generation: ag.generation,
      parent: ag.parent,
      startMicros: start.has(l) ? start.get(l)! : null,
      maxMicros: Math.max(peak.get(l) ?? 0, start.get(l) ?? 0),
    });
  }
  if (pool > 0) clusters.push({ label: POOL, kind: "pool", generation: 0, parent: null, startMicros: null, maxMicros: pool });

  const totalStart = [...start.values()].reduce((s, v) => s + v, 0);
  return {
    source: snap.source,
    sampleReason: null,
    intro: { kind: prev ? "audit" : "genesis", at: windows[0]!.since, totalMicros: totalStart },
    clusters,
    windows: out,
    nextAuditAt: snap.source === "live" ? nextAuditAt(fleet) : null,
  };
}
