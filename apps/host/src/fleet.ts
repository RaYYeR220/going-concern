import { randomBytes } from "node:crypto";
import type { Client, PrivateKey } from "@hiero-ledger/sdk";
import type { BookEntry, MerchantGenome } from "@going-concern/core";
import { Ledger } from "./books.js";
import type { Config } from "./config.js";
import { clientFor, keyFromHex, Mirror, type KeyedAccount } from "./hedera.js";
import type { AgentRow, Store } from "./store.js";
import { makeSandboxUpstream, makeUpstream, type UpstreamChat } from "./upstream.js";
import { makeTreasury, type Treasury } from "./treasury.js";

/** Everything a live agent needs at runtime. Built from the store, never cached across deaths. */
export interface AgentRuntime {
  row: AgentRow;
  account: KeyedAccount;
  key: PrivateKey;
  keyHex: `0x${string}`;
  client: Client;
  ledger: Ledger;
  upstream: UpstreamChat;
  /** every outgoing Hedera transfer goes through the Agent Kit with the treasury policy */
  treasury: Treasury;
}

/** Per-call ceiling an agent will ever sign upstream, regardless of what a vendor asks. */
export const MAX_UPSTREAM_PER_CALL_MICROS = 20_000n; // $0.02
/** an agent can move at most this much of each asset to its family in 24h */
export const TREASURY_CAP_HBAR_PER_DAY = 400;
export const TREASURY_CAP_USDC_PER_DAY = 20;

export class Fleet {
  readonly mirror: Mirror;
  /** shared only between the demo buyer and the merchant route, in-process */
  readonly demoSecret = randomBytes(24).toString("hex");
  private live = new Map<string, AgentRuntime>();
  private locks = new Map<string, Promise<unknown>>();

  private readonly sandboxUpstream: UpstreamChat | null;

  constructor(
    readonly cfg: Config,
    readonly store: Store,
  ) {
    this.mirror = new Mirror(cfg.net.mirror);
    const sandboxKey = process.env.SANDBOX_UPSTREAM_KEY;
    if (sandboxKey && cfg.HEDERA_NETWORK === "mainnet") throw new Error("the sandbox upstream is testnet-only");
    this.sandboxUpstream = sandboxKey ? makeSandboxUpstream(sandboxKey) : null;
  }

  /** a live agent's runtime; a dying one only when the caller is the one winding it down */
  runtime(label: string, opts: { allowDying?: boolean } = {}): AgentRuntime | null {
    const row = this.store.getAgent(label);
    if (!row || !(row.status === "alive" || (opts.allowDying && row.status === "dying"))) return null;
    const cached = this.live.get(label);
    if (cached) {
      cached.row = row; // status and genome always come from the store
      return cached;
    }
    const keyHex = this.store.agentKeyHex(label) as `0x${string}`;
    const key = keyFromHex(keyHex);
    const account: KeyedAccount = { accountId: row.accountId, key, evmAddress: row.evm };
    const client = clientFor(this.cfg.HEDERA_NETWORK, account);
    const rt: AgentRuntime = {
      row,
      account,
      key,
      keyHex,
      client,
      ledger: new Ledger(label, row.booksTopic, client, key, this.store),
      upstream: this.sandboxUpstream ?? makeUpstream(keyHex, MAX_UPSTREAM_PER_CALL_MICROS),
      treasury: makeTreasury({
        client,
        accountId: row.accountId,
        booksTopic: row.booksTopic,
        caps: { HBAR: TREASURY_CAP_HBAR_PER_DAY, [this.cfg.net.usdc.tokenId]: TREASURY_CAP_USDC_PER_DAY },
        allowedRecipients: () => this.allowedRecipients(label),
        spends: this.store.spendLog(row.accountId),
      }),
    };
    this.live.set(label, rt);
    return rt;
  }

  /** an agent may pay only its own family: parent, children, and the breeder as the heir of last resort */
  allowedRecipients(label: string): Set<string> {
    const me = this.store.getAgent(label);
    const out = new Set<string>();
    const breeder = this.store.get("breeder-account");
    if (breeder) out.add(breeder);
    if (!me) return out;
    if (me.parent) {
      const p = this.store.getAgent(me.parent);
      if (p && p.status === "alive") out.add(p.accountId);
    }
    for (const a of this.store.listAgents("alive")) if (a.parent === label) out.add(a.accountId);
    return out;
  }

  /** drop the cached runtime after a death; its client is closed only once nothing can still be using it */
  forget(label: string): void {
    const rt = this.live.get(label);
    this.live.delete(label);
    if (rt) setTimeout(() => rt.client.close(), 120_000).unref();
  }

  /** one thing at a time per agent: maker ticks, price reviews and the wind-down never overlap */
  withLock<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(label) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.locks.set(label, next.catch(() => undefined));
    return next;
  }

  /** retry every queued HCS write (sales settle even when a topic write hiccups) */
  async flushOutboxes(): Promise<void> {
    for (const label of this.store.outboxAgents()) {
      const rt = this.runtime(label, { allowDying: true });
      if (rt) await rt.ledger.flush().catch(() => undefined);
    }
  }

  alive(): AgentRow[] {
    return this.store.listAgents("alive");
  }

  merchantGenome(label: string): MerchantGenome | null {
    const row = this.store.getAgent(label);
    return row?.genome.species === "merchant" ? row.genome : null;
  }

  entry(rt: AgentRuntime, e: Omit<BookEntry, "v" | "agent" | "at">): BookEntry {
    return { v: 1, agent: rt.row.label, at: new Date().toISOString(), ...e };
  }
}
