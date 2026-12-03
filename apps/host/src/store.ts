import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BookEntry, Genome, Species } from "@going-concern/core";

/** pending: key saved, account not finished · alive · dying: being wound down · dead */
export type AgentStatus = "pending" | "alive" | "dying" | "dead";

export interface AgentRow {
  label: string;
  generation: number;
  parent: string | null;
  species: Species;
  genome: Genome;
  evm: `0x${string}`;
  accountId: string;
  booksTopic: string;
  status: AgentStatus;
  bornAt: string;
  diedAt: string | null;
  causeOfDeath: string | null;
  ensName: string | null;
}

/**
 * Local operational state. Nothing here is a source of truth for money:
 * balances and books are always re-derived from the chain. The store holds
 * the agents' keys (encrypted at rest) and a cache of what was published.
 */
export class Store {
  private db: DatabaseSync;
  private vaultKey: Buffer;

  constructor(dataDir: string, vaultKeyHex: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(join(dataDir, "fleet.sqlite"));
    this.vaultKey = Buffer.from(vaultKeyHex, "hex");
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS agents (
        label TEXT PRIMARY KEY,
        generation INTEGER NOT NULL,
        parent TEXT,
        species TEXT NOT NULL,
        genome TEXT NOT NULL,
        evm TEXT NOT NULL,
        account_id TEXT NOT NULL,
        books_topic TEXT NOT NULL,
        key_enc TEXT NOT NULL,
        status TEXT NOT NULL,
        born_at TEXT NOT NULL,
        died_at TEXT,
        cause_of_death TEXT,
        ens_name TEXT
      );
      CREATE TABLE IF NOT EXISTS entries (
        agent TEXT NOT NULL,
        seq INTEGER NOT NULL,
        hcs_tx TEXT NOT NULL,
        entry TEXT NOT NULL,
        PRIMARY KEY (agent, seq)
      );
      CREATE TABLE IF NOT EXISTS epochs (
        n INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        report TEXT NOT NULL,
        hcs_tx TEXT
      );
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS spends (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, asset TEXT NOT NULL, amount REAL NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent TEXT NOT NULL,
        topic TEXT NOT NULL,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        hcs_tx TEXT,
        seq INTEGER
      );
      CREATE TABLE IF NOT EXISTS decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent TEXT NOT NULL,
        at TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        hcs_tx TEXT
      );
    `);
  }

  // ---- key vault -------------------------------------------------------
  seal(secretHex: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.vaultKey, iv);
    const ct = Buffer.concat([c.update(secretHex, "utf8"), c.final()]);
    return [iv, c.getAuthTag(), ct].map((b) => b.toString("base64")).join(".");
  }

  open(sealed: string): string {
    const [iv, tag, ct] = sealed.split(".").map((s) => Buffer.from(s, "base64")) as [Buffer, Buffer, Buffer];
    const d = createDecipheriv("aes-256-gcm", this.vaultKey, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString("utf8");
  }

  // ---- agents ------------------------------------------------------------
  insertAgent(a: AgentRow, keyHex: string): void {
    this.db
      .prepare(
        `INSERT INTO agents (label, generation, parent, species, genome, evm, account_id, books_topic, key_enc, status, born_at, died_at, cause_of_death, ens_name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        a.label,
        a.generation,
        a.parent,
        a.species,
        JSON.stringify(a.genome),
        a.evm,
        a.accountId,
        a.booksTopic,
        this.seal(keyHex),
        a.status,
        a.bornAt,
        a.diedAt,
        a.causeOfDeath,
        a.ensName,
      );
  }

  agentKeyHex(label: string): string {
    const r = this.db.prepare(`SELECT key_enc FROM agents WHERE label = ?`).get(label) as { key_enc: string } | undefined;
    if (!r) throw new Error(`unknown agent ${label}`);
    return this.open(r.key_enc);
  }

  getAgent(label: string): AgentRow | null {
    const r = this.db.prepare(`SELECT * FROM agents WHERE label = ?`).get(label) as Record<string, unknown> | undefined;
    return r ? rowToAgent(r) : null;
  }

  listAgents(status?: AgentStatus): AgentRow[] {
    const rows = (
      status
        ? this.db.prepare(`SELECT * FROM agents WHERE status = ? ORDER BY born_at`).all(status)
        : this.db.prepare(`SELECT * FROM agents ORDER BY born_at`).all()
    ) as Record<string, unknown>[];
    return rows.map(rowToAgent);
  }

  updateGenome(label: string, genome: Genome): void {
    this.db.prepare(`UPDATE agents SET genome = ? WHERE label = ?`).run(JSON.stringify(genome), label);
  }

  setEnsName(label: string, name: string | null): void {
    this.db.prepare(`UPDATE agents SET ens_name = ? WHERE label = ?`).run(name, label);
  }

  /** the account and books topic exist: the agent is alive */
  completeBirth(label: string, accountId: string, booksTopic: string): void {
    this.db.prepare(`UPDATE agents SET account_id = ?, books_topic = ?, status = 'alive' WHERE label = ?`).run(accountId, booksTopic, label);
  }

  setAccount(label: string, accountId: string): void {
    this.db.prepare(`UPDATE agents SET account_id = ? WHERE label = ?`).run(accountId, label);
  }

  setStatus(label: string, status: AgentStatus): void {
    this.db.prepare(`UPDATE agents SET status = ? WHERE label = ?`).run(status, label);
  }

  markDead(label: string, cause: string, at: string): void {
    this.db.prepare(`UPDATE agents SET status = 'dead', died_at = ?, cause_of_death = ? WHERE label = ?`).run(at, cause, label);
  }

  // ---- books cache -------------------------------------------------------
  cacheEntry(agent: string, seq: number, hcsTx: string, e: BookEntry): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO entries (agent, seq, hcs_tx, entry) VALUES (?, ?, ?, ?)`)
      .run(agent, seq, hcsTx, JSON.stringify(e));
  }

  entries(agent: string): { seq: number; hcsTx: string; entry: BookEntry }[] {
    const rows = this.db.prepare(`SELECT seq, hcs_tx, entry FROM entries WHERE agent = ? ORDER BY seq`).all(agent) as {
      seq: number;
      hcs_tx: string;
      entry: string;
    }[];
    return rows.map((r) => ({ seq: r.seq, hcsTx: r.hcs_tx, entry: JSON.parse(r.entry) as BookEntry }));
  }

  // ---- decisions (mirrors what was written to HCS) -----------------------
  addDecision(agent: string, kind: string, body: unknown, hcsTx: string | null): void {
    this.db
      .prepare(`INSERT INTO decisions (agent, at, kind, body, hcs_tx) VALUES (?, ?, ?, ?, ?)`)
      .run(agent, new Date().toISOString(), kind, JSON.stringify(body), hcsTx);
  }

  decisions(agent?: string, limit = 50): { agent: string; at: string; kind: string; body: unknown; hcsTx: string | null }[] {
    const rows = (
      agent
        ? this.db.prepare(`SELECT * FROM decisions WHERE agent = ? ORDER BY id DESC LIMIT ?`).all(agent, limit)
        : this.db.prepare(`SELECT * FROM decisions ORDER BY id DESC LIMIT ?`).all(limit)
    ) as { agent: string; at: string; kind: string; body: string; hcs_tx: string | null }[];
    return rows.map((r) => ({ agent: r.agent, at: r.at, kind: r.kind, body: JSON.parse(r.body), hcsTx: r.hcs_tx }));
  }

  // ---- epochs --------------------------------------------------------------
  addEpoch(n: number, report: unknown, hcsTx: string | null): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO epochs (n, at, report, hcs_tx) VALUES (?, ?, ?, ?)`)
      .run(n, new Date().toISOString(), JSON.stringify(report), hcsTx);
  }

  epochs(): { n: number; at: string; report: unknown; hcsTx: string | null }[] {
    const rows = this.db.prepare(`SELECT * FROM epochs ORDER BY n`).all() as { n: number; at: string; report: string; hcs_tx: string | null }[];
    return rows.map((r) => ({ n: r.n, at: r.at, report: JSON.parse(r.report), hcsTx: r.hcs_tx }));
  }

  // ---- treasury spend log (survives restarts and runtime rebuilds) ------------
  spendLog(account: string) {
    return {
      usedSince: (asset: string, since: number): number => {
        const r = this.db
          .prepare(`SELECT COALESCE(SUM(amount), 0) AS s FROM spends WHERE account = ? AND asset = ? AND at > ?`)
          .get(account, asset, since) as { s: number };
        return r.s;
      },
      add: (asset: string, amount: number, at: number): number => {
        const r = this.db.prepare(`INSERT INTO spends (account, asset, amount, at) VALUES (?, ?, ?, ?)`).run(account, asset, amount, at);
        return Number(r.lastInsertRowid);
      },
      remove: (id: number): void => {
        this.db.prepare(`DELETE FROM spends WHERE id = ?`).run(id);
      },
    };
  }

  // ---- outbox: every HCS write is persisted before it is attempted ----------
  enqueue(agent: string, topic: string, kind: string, message: string): number {
    const r = this.db
      .prepare(`INSERT INTO outbox (agent, topic, kind, message, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(agent, topic, kind, message, new Date().toISOString());
    return Number(r.lastInsertRowid);
  }

  pendingOutbox(agent: string): { id: number; topic: string; kind: string; message: string; attempts: number }[] {
    return this.db
      .prepare(`SELECT id, topic, kind, message, attempts FROM outbox WHERE agent = ? AND hcs_tx IS NULL ORDER BY id`)
      .all(agent) as { id: number; topic: string; kind: string; message: string; attempts: number }[];
  }

  outboxAgents(): string[] {
    return (this.db.prepare(`SELECT DISTINCT agent FROM outbox WHERE hcs_tx IS NULL`).all() as { agent: string }[]).map((r) => r.agent);
  }

  outboxDone(id: number, hcsTx: string, seq: number): void {
    this.db.prepare(`UPDATE outbox SET hcs_tx = ?, seq = ? WHERE id = ?`).run(hcsTx, seq, id);
  }

  outboxRow(id: number): { hcs_tx: string | null; seq: number | null } {
    return this.db.prepare(`SELECT hcs_tx, seq FROM outbox WHERE id = ?`).get(id) as { hcs_tx: string | null; seq: number | null };
  }

  outboxFailed(id: number, error: string): void {
    this.db.prepare(`UPDATE outbox SET attempts = attempts + 1, last_error = ? WHERE id = ?`).run(error, id);
  }

  // ---- kv --------------------------------------------------------------------
  get(k: string): string | null {
    const r = this.db.prepare(`SELECT v FROM kv WHERE k = ?`).get(k) as { v: string } | undefined;
    return r?.v ?? null;
  }
  set(k: string, v: string): void {
    this.db.prepare(`INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)`).run(k, v);
  }
}

function rowToAgent(r: Record<string, unknown>): AgentRow {
  return {
    label: r.label as string,
    generation: r.generation as number,
    parent: (r.parent as string | null) ?? null,
    species: r.species as Species,
    genome: JSON.parse(r.genome as string) as Genome,
    evm: r.evm as `0x${string}`,
    accountId: r.account_id as string,
    booksTopic: r.books_topic as string,
    status: r.status as AgentStatus,
    bornAt: r.born_at as string,
    diedAt: (r.died_at as string | null) ?? null,
    causeOfDeath: (r.cause_of_death as string | null) ?? null,
    ensName: (r.ens_name as string | null) ?? null,
  };
}
