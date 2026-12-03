import type { BookEntry } from "@going-concern/core";
import type { Client, PrivateKey } from "@hiero-ledger/sdk";
import { publicError } from "./errors.js";
import { submitToTopic } from "./hedera.js";
import type { Store } from "./store.js";

/**
 * Writes an agent's book entries and decisions to its own HCS topic, in order.
 * The topic's submit key is the agent's key, so nobody else can write into its
 * books, and the agent's own account pays the HCS fee.
 *
 * Every message is persisted to the local outbox before it is sent, so a
 * settled sale is never lost to a network hiccup: the flusher retries until
 * the message is on the topic.
 */
export class Ledger {
  private flushing: Promise<void> = Promise.resolve();

  constructor(
    private readonly agent: string,
    private readonly topicId: string,
    private readonly client: Client,
    private readonly key: PrivateKey,
    private readonly store: Store,
  ) {}

  /** persist, then try to publish; resolves when this message is on the topic (or rejects, leaving it queued) */
  write(entry: BookEntry): Promise<{ txId: string; seq: number }> {
    const id = this.store.enqueue(this.agent, this.topicId, "entry", encodeEntry(entry));
    return this.flushUntil(id);
  }

  note(kind: string, body: Record<string, unknown>): Promise<{ txId: string; seq: number }> {
    const msg = fitDecision({ v: 1, t: "decision", agent: this.agent, kind, at: new Date().toISOString(), ...body });
    const id = this.store.enqueue(this.agent, this.topicId, `note:${kind}`, msg);
    return this.flushUntil(id);
  }

  /** a pre-encoded message (e.g. a maker decision record) that already fits one chunk */
  raw(kind: string, message: string): Promise<{ txId: string; seq: number }> {
    if (Buffer.byteLength(message) > 1024) throw new Error("message exceeds one HCS chunk");
    const id = this.store.enqueue(this.agent, this.topicId, kind, message);
    return this.flushUntil(id);
  }

  /** publish everything still queued for this agent, oldest first; stops at the first failure */
  flush(): Promise<void> {
    const run = async () => {
      for (const m of this.store.pendingOutbox(this.agent)) {
        try {
          const r = await submitToTopic(this.client, m.topic, this.key, m.message);
          this.store.outboxDone(m.id, r.txId, r.seq);
          if (m.kind === "entry") this.store.cacheEntry(this.agent, r.seq, r.txId, JSON.parse(m.message) as BookEntry);
          if (m.kind.startsWith("note:")) {
            const body = JSON.parse(m.message) as Record<string, unknown>;
            this.store.addDecision(this.agent, m.kind.slice(5), body, r.txId);
          }
        } catch (e) {
          this.store.outboxFailed(m.id, publicError(e));
          return;
        }
      }
    };
    const p = this.flushing.then(run, run);
    this.flushing = p.catch(() => undefined);
    return p;
  }

  private async flushUntil(id: number): Promise<{ txId: string; seq: number }> {
    await this.flush();
    const still = this.store.pendingOutbox(this.agent).find((m) => m.id === id);
    if (still) throw new Error(`queued for retry (${this.agent} outbox #${id})`);
    const done = this.store.outboxRow(id);
    return { txId: done.hcs_tx!, seq: done.seq! };
  }
}

export function encodeEntry(e: BookEntry): string {
  const msg = JSON.stringify({ t: "entry", ...e });
  if (Buffer.byteLength(msg) > 1024) throw new Error("book entry exceeds one HCS chunk");
  return msg;
}

export { decodeMessage, type TopicMessage } from "@going-concern/audit";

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

/**
 * Fleet announcements must stay one chunk so anyone can rebuild the fleet from
 * the topic: optional fields are dropped, then lists are shortened, never the core facts.
 */
export function fitAnnouncement(payload: Record<string, unknown>, maxBytes = 1000): string {
  const p: Record<string, unknown> = { ...payload };
  const optional = ["genomeSummary", "reason", "ensTxs", "estateTxs", "standings", "actions"];
  let msg = JSON.stringify(p);
  for (const k of optional) {
    if (Buffer.byteLength(msg) <= maxBytes) break;
    const v = p[k];
    if (Array.isArray(v) && v.length > 2) p[k] = [...v.slice(0, 2), `+${v.length - 2} more`];
    else if (typeof v === "string" && v.length > 80) p[k] = `${v.slice(0, 80)}…`;
    else delete p[k];
    msg = JSON.stringify(p);
  }
  if (Buffer.byteLength(msg) > maxBytes) throw new Error("announcement exceeds one HCS chunk");
  return msg;
}
