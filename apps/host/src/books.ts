import type { BookEntry } from "@going-concern/core";
import type { Client, PrivateKey } from "@hiero-ledger/sdk";
import { submitToTopic } from "./hedera.js";
import type { Store } from "./store.js";

/**
 * Writes an agent's book entries to its own HCS topic, one message per entry,
 * in order. The topic's submit key is the agent's key, so nobody else can
 * write into its books, and the agent's own account pays the HCS fee.
 */
export class Ledger {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly agent: string,
    private readonly topicId: string,
    private readonly client: Client,
    private readonly key: PrivateKey,
    private readonly store: Store,
  ) {}

  write(entry: BookEntry): Promise<{ txId: string; seq: number }> {
    const run = async () => {
      const msg = encodeEntry(entry);
      const r = await submitToTopic(this.client, this.topicId, this.key, msg);
      this.store.cacheEntry(this.agent, r.seq, r.txId, entry);
      return r;
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  /** decisions share the topic so the audit trail and the money sit side by side */
  note(kind: string, body: Record<string, unknown>): Promise<{ txId: string; seq: number }> {
    const run = async () => {
      const msg = fitDecision({ v: 1, t: "decision", agent: this.agent, kind, at: new Date().toISOString(), ...body });
      const r = await submitToTopic(this.client, this.topicId, this.key, msg);
      this.store.addDecision(this.agent, kind, body, r.txId);
      return r;
    };
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => undefined);
    return p;
  }
}

export function encodeEntry(e: BookEntry): string {
  const msg = JSON.stringify({ t: "entry", ...e });
  if (Buffer.byteLength(msg) > 1024) throw new Error("book entry exceeds one HCS chunk");
  return msg;
}

export type TopicMessage =
  | ({ t: "entry" } & BookEntry)
  | { t: "decision"; v: 1; agent: string; kind: string; at: string; [k: string]: unknown }
  | { t: string; [k: string]: unknown };

export function decodeMessage(raw: string): TopicMessage | null {
  try {
    const m = JSON.parse(raw) as TopicMessage;
    return typeof m === "object" && m && typeof m.t === "string" ? m : null;
  } catch {
    return null;
  }
}

/** Keep a decision inside one HCS chunk by shortening its free-text rationale, never by cutting JSON. */
export function fitDecision(payload: Record<string, unknown>, maxBytes = 1000): string {
  const p = { ...payload };
  let msg = JSON.stringify(p);
  while (Buffer.byteLength(msg) > maxBytes && typeof p.rationale === "string" && p.rationale.length > 40) {
    p.rationale = `${p.rationale.slice(0, Math.floor(p.rationale.length * 0.7))}…`;
    msg = JSON.stringify(p);
  }
  if (Buffer.byteLength(msg) > maxBytes) throw new Error("decision record exceeds one HCS chunk");
  return msg;
}
