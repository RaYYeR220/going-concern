/**
 * Typed client for the fleet host. Server-side only (pages fetch with a short revalidate).
 * When the host is unreachable the pages may fall back to the bundled sample run,
 * and every page that does so says so on screen.
 */
import sampleRaw from "@/sample/sample-api.json";
import type { AgentDetail, AuditBooks, EpochRow, FeedRow, Fleet, Source } from "./types";

export const API_URL = (process.env.NEXT_PUBLIC_API_URL ?? "").replace(/\/+$/, "");
const SAMPLE_FALLBACK = (process.env.GC_SAMPLE_FALLBACK ?? "on").toLowerCase() !== "off";
const REVALIDATE = 15;

interface SampleBundle {
  now: string;
  fleet: Fleet;
  agents: Record<string, AgentDetail>;
  audits: Record<string, AuditBooks>;
  epochs: EpochRow[];
  feed: FeedRow[];
}
const sample = sampleRaw as unknown as SampleBundle;

type Got<T> = { ok: true; data: T } | { ok: false; status: number | null };

async function get<T>(path: string, timeoutMs = 6000, revalidate = REVALIDATE): Promise<Got<T>> {
  if (!API_URL) return { ok: false, status: null };
  try {
    const r = await fetch(`${API_URL}${path}`, {
      headers: { accept: "application/json" },
      next: { revalidate },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return { ok: false, status: r.status };
    return { ok: true, data: (await r.json()) as T };
  } catch {
    return { ok: false, status: null };
  }
}

/** Fleet, epochs and feed from one source: never live numbers mixed with sample ones. */
export interface Snapshot {
  source: Source;
  fleet: Fleet;
  epochs: EpochRow[];
  feed: FeedRow[];
  /** the moment the snapshot describes (the sample run has its own clock) */
  now: string;
}

export type SnapshotResult = { ok: true; snap: Snapshot } | { ok: false; reason: "unreachable" };

export async function getSnapshot(opts: { allowSample?: boolean } = {}): Promise<SnapshotResult> {
  const [fleet, epochs, feed] = await Promise.all([get<Fleet>("/api/fleet"), get<EpochRow[]>("/api/epochs"), get<FeedRow[]>("/api/feed")]);
  if (fleet.ok) {
    return {
      ok: true,
      snap: {
        source: "live",
        fleet: fleet.data,
        epochs: epochs.ok && Array.isArray(epochs.data) ? epochs.data : [],
        feed: feed.ok && Array.isArray(feed.data) ? feed.data : [],
        now: new Date().toISOString(),
      },
    };
  }
  if (opts.allowSample ?? SAMPLE_FALLBACK) return { ok: true, snap: sampleSnapshot() };
  return { ok: false, reason: "unreachable" };
}

export function sampleSnapshot(): Snapshot {
  return { source: "sample", fleet: sample.fleet, epochs: sample.epochs, feed: sample.feed, now: sample.now };
}

export type AgentResult =
  | { kind: "ok"; source: Source; agent: AgentDetail }
  | { kind: "not-found" }
  | { kind: "unreachable" };

export async function getAgent(label: string, source: Source): Promise<AgentResult> {
  if (source === "sample") {
    const a = sample.agents[label];
    return a ? { kind: "ok", source: "sample", agent: a } : { kind: "not-found" };
  }
  const r = await get<AgentDetail>(`/api/agents/${encodeURIComponent(label)}`);
  if (r.ok) return { kind: "ok", source: "live", agent: r.data };
  if (r.status === 404) return { kind: "not-found" };
  return { kind: "unreachable" };
}

export type AuditResult = { kind: "ok"; books: AuditBooks } | { kind: "unavailable"; why: string };

/** The audit re-reads the chain for every entry; the host caches it, so give it time on a cold start. */
export async function getAudit(label: string, source: Source): Promise<AuditResult> {
  if (source === "sample") {
    const b = sample.audits[label];
    return b ? { kind: "ok", books: b } : { kind: "unavailable", why: "no books for this agent" };
  }
  const r = await get<AuditBooks>(`/api/agents/${encodeURIComponent(label)}/audit`, 25_000, 60);
  if (r.ok) return { kind: "ok", books: r.data };
  return { kind: "unavailable", why: r.status === 503 ? "a public data source did not answer; the audit runs again on the next visit" : "the audit could not be reached" };
}

/** Details for several agents at once (the hero needs their book entries). */
export async function getAgents(labels: string[], source: Source): Promise<Record<string, AgentDetail>> {
  const out: Record<string, AgentDetail> = {};
  const results = await Promise.all(labels.map((l) => getAgent(l, source)));
  results.forEach((r, i) => {
    if (r.kind === "ok") out[labels[i]!] = r.agent;
  });
  return out;
}

export const sampleFallbackEnabled = SAMPLE_FALLBACK;
