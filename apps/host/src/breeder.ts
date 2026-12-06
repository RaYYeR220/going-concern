import {
  AccountDeleteTransaction,
  AccountId,
  PrivateKey,
  TokenAssociateTransaction,
  TokenDissociateTransaction,
  TokenId,
  TransferTransaction,
  type Client,
} from "@hiero-ledger/sdk";
import type { Genome, MerchantGenome } from "@going-concern/core";
import { SAUCERSWAP_V2, findTopUps, microsToTinybar, readFleet, rebuildBooks, splitDust, tinybarToMicros, toMirrorTxId, type Books } from "@going-concern/audit";
import type { BaseMoney } from "./base.js";
import { fitAnnouncement } from "./books.js";
import { classifyPayer, registerBuilderAccount } from "./counterparties.js";
import { publicError } from "./errors.js";
import type { AgentRuntime, Fleet } from "./fleet.js";
import { TREASURY_CAP_USDC_PER_DAY } from "./fleet.js";
import { describeGenome, GENESIS, mutate, nextLabel, BOUNDS } from "./genetics.js";
import { clientFor, createAgentAccount, createBooksTopic, evmAddressOf, keyFromHex, paidBy, sleep, submitToTopic, transferToken, type KeyedAccount } from "./hedera.js";
import type { AgentRow } from "./store.js";
import { clamp, think } from "./think.js";

/** ENS side of a birth or a death. Implemented by the naming adapter; a no-op port exists for local runs. */
export interface NamingPort {
  spawn(a: AgentRow, endpoint: string): Promise<{ name: string; txs: string[] }>;
  prune(label: string): Promise<{ txs: string[] }>;
  /** the agent itself edits its own price record (EAC setter role) */
  agentSetPrice(label: string, agentKeyHex: `0x${string}`, priceMicros: number): Promise<string | null>;
}

/** Maker species hooks. */
export interface MakerPort {
  tick(rt: AgentRuntime): Promise<void>;
  /** close every position and leave only plain HBAR/USDC in the account */
  close(rt: AgentRuntime): Promise<void>;
  positionValueMicros(rt: AgentRuntime): Promise<bigint>;
}

export interface Seed {
  hederaTinybar: bigint;
  hederaUsdcMicros: bigint;
  baseUsdcMicros: bigint;
}

type Pick6 = Pick<Books, "revenueExternal" | "revenueDemo" | "vendorCosts" | "networkFees" | "operatingProfit" | "unverified" | "errors">;
export interface AgentStanding {
  label: string;
  species: string;
  generation: number;
  ageEpochs: number;
  equityMicros: bigint;
  /** a lookup failed while auditing this agent: no decision is taken against it this epoch */
  uncertain: boolean;
  epoch: Pick6;
  lifetime: Pick6 & Pick<Books, "externalPayers">;
}

export const MIN_ALIVE = 2;
/** an agent born up to a quarter of an epoch after another has been through the same audits */
export const MATURITY_SLACK_EPOCHS = 0.25;
// $0.25: below this an agent cannot pay for another epoch of thinking + fees (lower on testnet, where seeds are cents)
const INSOLVENCY_FLOOR_MICROS = BigInt(process.env.INSOLVENCY_FLOOR_MICROS ?? "250000");
// $0.50: a child must start well above the insolvency floor
const MIN_CHILD_SEED_MICROS = BigInt(process.env.MIN_CHILD_SEED_MICROS ?? "500000");
const MAX_CHILD_SEED_MICROS = 3_000_000n;

/**
 * The breeder runs the going-concern audit. It never adds money after genesis:
 * children are funded by their parents, and capital released by a death goes
 * to the parent (or back to the breeder if the parent is dead).
 *
 * Every step that moves money is written so that a crash or a failed
 * transaction leaves a state the next run can finish: keys are stored before
 * accounts are funded, a wind-down is marked before it starts and resumes
 * where it stopped, and one failing agent never blocks the rest of an epoch.
 */
export class Breeder {
  private readonly breederClient: Client;

  constructor(
    private readonly fleet: Fleet,
    private readonly breeder: KeyedAccount,
    private readonly baseMoney: BaseMoney,
    private readonly naming: NamingPort,
    private readonly maker: MakerPort,
    private readonly fleetTopic: string,
  ) {
    this.breederClient = clientFor(fleet.cfg.HEDERA_NETWORK, breeder);
  }

  private get cfg() {
    return this.fleet.cfg;
  }

  announce(kind: string, body: Record<string, unknown>) {
    const msg = fitAnnouncement({ v: 1, t: kind, at: new Date().toISOString(), ...body });
    return submitToTopic(this.breederClient, this.fleetTopic, this.breeder.key, msg);
  }

  /** the breeder declares which payers it controls, so anyone auditing can tell them from customers */
  async declareBuilderAccounts(): Promise<void> {
    const builder = JSON.parse(this.fleet.store.get("builder-accounts") ?? "[]") as string[];
    const demo = JSON.parse(this.fleet.store.get("demo-accounts") ?? "[]") as string[];
    const sig = JSON.stringify([builder.sort(), demo.sort()]);
    if (this.fleet.store.get("builder-accounts-declared") === sig) return;
    await this.announce("builder-accounts", { builder, demo });
    this.fleet.store.set("builder-accounts-declared", sig);
  }

  /** the breeder inherits estates; it must hold USDC to receive one */
  async ensureBreederUsdc(): Promise<void> {
    const tokens = await this.fleet.mirror.accountTokens(this.breeder.accountId).catch(() => null);
    if (!tokens || tokens.some((t) => t.tokenId === this.cfg.net.usdc.tokenId)) return;
    const tx = await new TokenAssociateTransaction()
      .setAccountId(AccountId.fromString(this.breeder.accountId))
      .setTokenIds([TokenId.fromString(this.cfg.net.usdc.tokenId)])
      .freezeWith(this.breederClient)
      .sign(this.breeder.key);
    await (await tx.execute(this.breederClient)).getReceipt(this.breederClient).catch(() => undefined);
  }

  // ---------------------------------------------------------------- births
  async birth(opts: { genome: Genome; generation: number; parent: AgentRuntime | null; seed: Seed; reason: string }): Promise<AgentRow> {
    const { genome, generation, parent, seed } = opts;
    const used = new Set(this.fleet.store.listAgents().map((a) => a.label));
    const label = nextLabel(generation, used);
    const key = PrivateKey.generateECDSA();
    const keyHex = `0x${key.toStringRaw()}` as `0x${string}`;
    const evm = evmAddressOf(key);

    // 1. the key is stored before a single tinybar moves: a crash can never strand a funded account
    const row: AgentRow = {
      label,
      generation,
      parent: parent?.row.label ?? null,
      species: genome.species,
      genome,
      evm,
      accountId: "",
      booksTopic: "",
      status: "pending",
      bornAt: new Date().toISOString(),
      diedAt: null,
      causeOfDeath: null,
      ensName: null,
    };
    this.fleet.store.insertAgent(row, keyHex);

    const funder: KeyedAccount = parent ? parent.account : this.breeder;
    const funderClient = parent ? parent.client : this.breederClient;
    // a parent pays only for the account itself here; the rest of the seed moves through its treasury policy
    const openingTinybar = parent ? min(seed.hederaTinybar, 100_000_000n) : seed.hederaTinybar;
    let created: { accountId: string; txId: string };
    try {
      created = await createAgentAccount(funderClient, key, openingTinybar, `going concern ${label}`);
    } catch (e) {
      this.fleet.store.markDead(label, `stillborn: ${publicError(e, 120)}`, new Date().toISOString());
      throw e;
    }
    this.fleet.store.setAccount(label, created.accountId);
    await this.completeBirth(label, key, created.accountId);

    const rt = this.fleet.runtime(label)!;
    const capitalTxs: { chain: string; tx: string; what: string; amount: bigint }[] = [
      { chain: this.cfg.net.caip2, tx: created.txId, what: "account+hbar", amount: openingTinybar },
    ];
    // 2. the rest of the seed: each leg is independent, a failed leg is recorded and the child lives with what arrived
    const legs: [string, () => Promise<{ tx: string; amount: bigint; what: string; chain: string } | null>][] = [
      [
        "hbar",
        async () => {
          const rest = seed.hederaTinybar - openingTinybar;
          if (!parent || rest <= 0n) return null;
          const tx = await parent.treasury.sendHbar(created.accountId, Number(rest) / 1e8, `seed ${label}`);
          return { tx, amount: rest, what: "hbar", chain: this.cfg.net.caip2 };
        },
      ],
      [
        "usdc",
        async () => {
          if (seed.hederaUsdcMicros <= 0n) return null;
          const tx = parent
            ? await parent.treasury.sendToken(this.cfg.net.usdc.tokenId, created.accountId, Number(seed.hederaUsdcMicros) / 1e6, `seed ${label}`)
            : await transferToken(funderClient, funder, created.accountId, this.cfg.net.usdc.tokenId, seed.hederaUsdcMicros, `seed ${label}`);
          return { tx, amount: seed.hederaUsdcMicros, what: "usdc", chain: this.cfg.net.caip2 };
        },
      ],
      [
        "base",
        async () => {
          if (seed.baseUsdcMicros <= 0n) return null;
          const tx = parent
            ? await this.baseMoney.sendWithAuthorization(parent.keyHex, evm, seed.baseUsdcMicros)
            : await this.baseMoney.sendFromRelayer(evm, seed.baseUsdcMicros);
          return { tx, amount: seed.baseUsdcMicros, what: "base-usdc", chain: "eip155:8453" };
        },
      ],
    ];
    for (const [name, leg] of legs) {
      try {
        const r = await leg();
        if (r) capitalTxs.push(r);
      } catch (e) {
        await rt.ledger.note("seed-leg-failed", { leg: name, rationale: publicError(e, 200) }).catch(() => undefined);
      }
    }

    let seedUsd = 0n;
    for (const c of capitalTxs) {
      const usd = c.what === "account+hbar" || c.what === "hbar" ? await tinybarToMicros(c.amount) : c.amount;
      seedUsd += usd;
      await rt.ledger
        .write(
          this.fleet.entry(rt, {
            kind: "capital-in",
            category: parent ? "seed-from-parent" : "seed-from-breeder",
            amount: c.amount.toString(),
            asset:
              c.what === "account+hbar" || c.what === "hbar"
                ? { kind: "hbar" }
                : c.what === "usdc"
                  ? { kind: "hts", tokenId: this.cfg.net.usdc.tokenId, decimals: 6, symbol: "USDC" }
                  : { kind: "erc20", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, symbol: "USDC" },
            chain: c.chain as "hedera:mainnet",
            txRef: c.tx,
            counterparty: funder.accountId,
            counterpartyClass: "internal",
            usdMicros: usd.toString(),
            note: c.what,
          }),
        )
        .catch(() => undefined); // queued in the outbox; the flusher publishes it
    }
    if (parent) {
      await parent.ledger
        .note("fund-child", { child: label, childAccount: created.accountId, seedUsdMicros: seedUsd.toString(), txs: capitalTxs.map((c) => c.tx) })
        .catch(() => undefined);
    }

    await this.nameAgent(label, rt.ledger);

    this.fleet.store.set(`seed-micros:${label}`, seedUsd.toString());
    if (!parent) this.fleet.store.set("genesis-seed-micros", (BigInt(this.fleet.store.get("genesis-seed-micros") ?? "0") + seedUsd).toString());
    const born = this.fleet.store.getAgent(label)!;
    await this.announce("birth", {
      label,
      generation,
      parent: born.parent,
      species: genome.species,
      genome,
      genomeSummary: describeGenome(genome),
      account: born.accountId,
      evm,
      books: born.booksTopic,
      seedUsdMicros: seedUsd.toString(),
      reason: opts.reason,
    }).catch(async (e) => {
      // the birth notice is how the world learns the agent exists: keep it for the next run
      this.fleet.store.set(`unannounced-birth:${label}`, publicError(e));
    });
    return born;
  }

  /** account exists: make sure it holds USDC and has its own books, then it is alive (idempotent) */
  private async completeBirth(label: string, key: PrivateKey, accountId: string): Promise<void> {
    const self: KeyedAccount = { accountId, key, evmAddress: evmAddressOf(key) };
    const selfClient = clientFor(this.cfg.HEDERA_NETWORK, self);
    try {
      const tokens = await this.fleet.mirror.accountTokens(accountId).catch(() => []);
      if (!tokens.some((t) => t.tokenId === this.cfg.net.usdc.tokenId)) {
        const tx = await new TokenAssociateTransaction()
          .setAccountId(AccountId.fromString(accountId))
          .setTokenIds([TokenId.fromString(this.cfg.net.usdc.tokenId)])
          .freezeWith(selfClient)
          .sign(key);
        await (await tx.execute(selfClient)).getReceipt(selfClient);
      }
      const row = this.fleet.store.getAgent(label)!;
      const topic = row.booksTopic || (await createBooksTopic(selfClient, key, `going concern books ${label}`)).topicId;
      this.fleet.store.completeBirth(label, accountId, topic);
    } finally {
      selfClient.close();
    }
  }

  /** after a crash: finish births whose account exists, bury the ones that never got one */
  async recoverPending(): Promise<void> {
    for (const a of this.fleet.store.listAgents("pending")) {
      const key = keyFromHex(this.fleet.store.agentKeyHex(a.label));
      const accountId = a.accountId || (await this.fleet.mirror.accountForEvm(a.evm));
      if (!accountId) {
        this.fleet.store.markDead(a.label, "stillborn: no account was ever created", new Date().toISOString());
        continue;
      }
      this.fleet.store.setAccount(a.label, accountId);
      await this.completeBirth(a.label, key, accountId).catch(() => undefined);
      const done = this.fleet.store.getAgent(a.label)!;
      if (done.status === "alive") {
        await this.announce("birth", {
          label: done.label,
          generation: done.generation,
          parent: done.parent,
          species: done.species,
          genome: done.genome,
          account: done.accountId,
          evm: done.evm,
          books: done.booksTopic,
          reason: "birth completed after a restart",
        }).catch(() => undefined);
      }
    }
    for (const a of this.fleet.store.listAgents("alive")) {
      if (!this.fleet.store.get(`unannounced-birth:${a.label}`)) continue;
      await this.announce("birth", { label: a.label, generation: a.generation, parent: a.parent, species: a.species, genome: a.genome, account: a.accountId, evm: a.evm, books: a.booksTopic })
        .then(() => this.fleet.store.set(`unannounced-birth:${a.label}`, ""))
        .catch(() => undefined);
    }
  }

  async genesis(seedFor: (g: Genome) => Seed): Promise<AgentRow[]> {
    registerBuilderAccount(this.fleet, this.breeder.accountId, "builder");
    await this.ensureBreederUsdc();
    await this.declareBuilderAccounts();
    const out: AgentRow[] = [];
    const only = process.env.GENESIS_SPECIES; // e.g. "merchant" for a small testnet fleet
    for (let i = 0; i < GENESIS.length; i++) {
      if (only && GENESIS[i]!.species !== only) continue;
      // idempotent: a rerun after a failure never seeds the same genesis slot twice
      if (this.fleet.store.get(`genesis-slot:${i}`)) continue;
      this.fleet.store.set(`genesis-slot:${i}`, "started");
      const row = await this.birth({ genome: GENESIS[i]!, generation: 0, parent: null, seed: seedFor(GENESIS[i]!), reason: "genesis" });
      this.fleet.store.set(`genesis-slot:${i}`, row.label);
      if (!this.fleet.store.get("genesis-at")) this.fleet.store.set("genesis-at", new Date().toISOString());
      out.push(row);
    }
    return out;
  }

  // ---------------------------------------------------------------- deaths
  /**
   * Wind an agent down. Marked "dying" first, so it stops selling; every step is
   * idempotent and the breeder pays the fees, so a broke agent can still be closed
   * and a failed run simply resumes at the next audit.
   */
  async death(label: string, cause: string): Promise<void> {
    await this.fleet.withLock(label, async () => {
      const row = this.fleet.store.getAgent(label);
      if (!row || row.status === "dead" || row.status === "pending") return;
      if (row.status === "alive") {
        this.fleet.store.setStatus(label, "dying");
        this.fleet.store.set(`death-cause:${label}`, cause);
      }
      const why = this.fleet.store.get(`death-cause:${label}`) ?? cause;
      const rt = this.fleet.runtime(label, { allowDying: true })!;
      const parentRow = rt.row.parent ? this.fleet.store.getAgent(rt.row.parent) : null;
      const heirAlive = parentRow?.status === "alive";
      const heirAccount = heirAlive ? parentRow!.accountId : this.breeder.accountId;
      const heirEvm = heirAlive ? parentRow!.evm : this.breeder.evmAddress;

      // in-flight requests finish against the old state before money moves
      await sleep(3000);
      if (rt.row.species === "maker") await this.maker.close(rt).catch(() => undefined);

      // Base float: signed by the dying agent, relayed (and paid for) by the breeder
      const baseLeft = await this.baseMoney.usdcBalance(rt.row.evm);
      let baseTx: string | null = null;
      if (baseLeft > 0n) baseTx = await this.baseMoney.sendWithAuthorization(rt.keyHex, heirEvm, baseLeft);

      // Hedera: every token to the heir, then dissociate, then delete; the breeder pays every fee
      const estateTxs: string[] = [];
      for (let round = 0; round < 3; round++) {
        const tokens = await this.fleet.mirror.accountTokens(rt.row.accountId);
        const held = tokens.filter((t) => t.balance > 0n);
        if (!held.length) break;
        for (const t of held) {
          try {
            const tx = new TransferTransaction()
              .addTokenTransfer(TokenId.fromString(t.tokenId), AccountId.fromString(rt.row.accountId), -Number(t.balance))
              .addTokenTransfer(TokenId.fromString(t.tokenId), AccountId.fromString(heirAccount), Number(t.balance))
              .setTransactionMemo(`estate of ${label}`);
            estateTxs.push(await paidBy(this.breederClient, tx, rt.key));
          } catch (e) {
            await rt.ledger.note("estate-transfer-failed", { token: t.tokenId, rationale: publicError(e, 200) }).catch(() => undefined);
          }
        }
        await sleep(4000); // let the mirror node catch up before re-reading
      }

      await rt.ledger.note("obituary", { cause: why, heir: heirAccount, estate: estateTxs.length, rationale: `going-concern audit failed: ${why}` }).catch(() => undefined);
      await rt.ledger.flush().catch(() => undefined);

      const associated = (await this.fleet.mirror.accountTokens(rt.row.accountId)).map((t) => t.tokenId);
      if (associated.length) {
        const dis = new TokenDissociateTransaction()
          .setAccountId(AccountId.fromString(rt.row.accountId))
          .setTokenIds(associated.map((t) => TokenId.fromString(t)));
        await paidBy(this.breederClient, dis, rt.key);
      }
      const del = new AccountDeleteTransaction()
        .setAccountId(AccountId.fromString(rt.row.accountId))
        .setTransferAccountId(AccountId.fromString(heirAccount));
      const delTx = await paidBy(this.breederClient, del, rt.key);

      let ensTxs: string[] = [];
      try {
        ensTxs = (await this.naming.prune(label)).txs;
      } catch (e) {
        ensTxs = [`prune failed: ${publicError(e, 80)}`];
        this.fleet.store.set(`ens-prune-pending:${label}`, "1"); // retried at the next audit
      }

      this.fleet.store.markDead(label, why, new Date().toISOString());
      this.fleet.store.setEnsName(label, null);
      this.fleet.forget(label);
      await this.announce("death", { label, cause: why, heir: heirAccount, accountDeleteTx: delTx, baseTx, estateTxs, ensTxs }).catch(() => undefined);
    });
  }

  // ---------------------------------------------------------------- the audit
  async standing(row: AgentRow, since: string): Promise<AgentStanding> {
    const rt = this.fleet.runtime(row.label)!;
    const common = {
      agent: row.label,
      accountId: row.accountId,
      evm: row.evm,
      topicId: row.booksTopic,
      baseRpc: this.cfg.BASE_RPC,
      usdcTokenId: this.cfg.net.usdc.tokenId,
      classify: (p: string) => classifyPayer(this.fleet, p),
    };
    const lifetime = await rebuildBooks(this.fleet.mirror, common);
    const epoch = await rebuildBooks(this.fleet.mirror, { ...common, since });
    const pick = (b: Books): Pick6 => ({
      revenueExternal: b.revenueExternal,
      revenueDemo: b.revenueDemo,
      vendorCosts: b.vendorCosts,
      networkFees: b.networkFees,
      operatingProfit: b.operatingProfit,
      unverified: b.unverified,
      errors: b.errors,
    });
    let equity = -1n;
    let equityFailed = false;
    try {
      equity = await this.equity(rt);
    } catch {
      equityFailed = true;
    }
    return {
      label: row.label,
      species: row.species,
      generation: row.generation,
      ageEpochs: (Date.now() - Date.parse(row.bornAt)) / (this.cfg.EPOCH_HOURS * 3_600_000),
      equityMicros: equity,
      uncertain: equityFailed || lifetime.errors > 0 || epoch.errors > 0,
      epoch: pick(epoch),
      lifetime: { ...pick(lifetime), externalPayers: lifetime.externalPayers },
    };
  }

  async equity(rt: AgentRuntime): Promise<bigint> {
    const bal = await this.fleet.mirror.balances(rt.row.accountId);
    const hbar = await tinybarToMicros(bal.hbarTinybar);
    const usdc = bal.tokens.get(this.cfg.net.usdc.tokenId) ?? 0n;
    const baseUsdc = await this.baseMoney.usdcBalance(rt.row.evm);
    const pos = rt.row.species === "maker" ? await this.maker.positionValueMicros(rt) : 0n;
    return hbar + usdc + baseUsdc + pos;
  }

  /** Registers the agent's ENS name; a failure is written to its books and retried at the next audit. */
  async nameAgent(label: string, ledger: { note(kind: string, body: Record<string, unknown>): Promise<unknown> }): Promise<string | null> {
    try {
      const ens = await this.naming.spawn(this.fleet.store.getAgent(label)!, `${this.cfg.PUBLIC_URL}/a/${label}/v1/chat/completions`);
      this.fleet.store.setEnsName(label, ens.name);
      return ens.name;
    } catch (e) {
      await ledger.note("ens-spawn-failed", { rationale: publicError(e, 300) }).catch(() => undefined);
      return null;
    }
  }

  async epoch(): Promise<Record<string, unknown>> {
    const n = this.fleet.store.epochs().length + 1;
    const startedAt = new Date().toISOString();
    const since = this.fleet.store.get("last-epoch-at") ?? this.fleet.store.get("genesis-at") ?? new Date(0).toISOString();
    const actions: { kind: string; label: string; why: string }[] = [];
    let noBirth: string | null = null;
    const failures: { step: string; label: string; error: string }[] = [];
    const standings: AgentStanding[] = [];
    try {
      // 0. finish any wind-down a previous run could not complete, and any name that was not pruned yet
      await this.recoverPending().catch(() => undefined);
      for (const a of this.fleet.store.listAgents("dying")) {
        await this.death(a.label, "resumed").catch((e) => failures.push({ step: "death-resume", label: a.label, error: publicError(e, 120) }));
      }
      for (const a of this.fleet.store.listAgents("dead")) {
        if (this.fleet.store.get(`ens-prune-pending:${a.label}`) !== "1") continue;
        try {
          const r = await this.naming.prune(a.label);
          this.fleet.store.set(`ens-prune-pending:${a.label}`, "");
          await this.announce("pruned", { label: a.label, ensTxs: r.txs }).catch(() => undefined);
        } catch (e) {
          failures.push({ step: "ens-prune-retry", label: a.label, error: publicError(e, 120) });
        }
      }

      // a name that could not be registered at birth is retried at every audit
      for (const row of this.fleet.alive()) {
        if (row.ensName) continue;
        const rt = this.fleet.runtime(row.label);
        if (!rt) continue;
        const name = await this.nameAgent(row.label, rt.ledger);
        if (name) await this.announce("named", { label: row.label, name }).catch(() => undefined);
        else failures.push({ step: "ens-spawn-retry", label: row.label, error: "spawn failed (noted on its books)" });
      }

      for (const row of this.fleet.alive()) {
        try {
          standings.push(await this.standing(row, since));
        } catch (e) {
          failures.push({ step: "standing", label: row.label, error: publicError(e, 120) });
        }
      }
      const sure = standings.filter((s) => !s.uncertain);

      // 1. insolvency: cannot pay for another epoch (only judged on a complete audit)
      for (const s of sure) {
        if (s.equityMicros >= INSOLVENCY_FLOOR_MICROS) continue;
        try {
          await this.death(s.label, `insolvent: equity $${fmt(s.equityMicros)} below the $${fmt(INSOLVENCY_FLOOR_MICROS)} floor`);
          actions.push({ kind: "death", label: s.label, why: "insolvent" });
        } catch (e) {
          failures.push({ step: "death", label: s.label, error: publicError(e, 120) });
        }
      }
      let living = standings.filter((s) => this.fleet.store.getAgent(s.label)?.status === "alive");

      // 2. the weakest loss-maker goes, if the fleet can spare it
      // "two epochs old" means it has been through two audits: agents born minutes apart in the same genesis (or the
      // same epoch) count as the same age, so the choice falls on the worst result, not on who was created first
      const mature = living.filter((s) => !s.uncertain && s.ageEpochs >= 2 - MATURITY_SLACK_EPOCHS && s.lifetime.operatingProfit < 0n);
      if (living.length > MIN_ALIVE && mature.length) {
        const worst = mature.sort((a, b) => cmp(a.lifetime.operatingProfit, b.lifetime.operatingProfit))[0]!;
        try {
          await this.death(worst.label, `not a going concern: lifetime operating result $${fmt(worst.lifetime.operatingProfit)} after ${worst.ageEpochs.toFixed(1)} epochs`);
          actions.push({ kind: "death", label: worst.label, why: "worst loss-maker" });
          living = living.filter((s) => s.label !== worst.label);
        } catch (e) {
          failures.push({ step: "death", label: worst.label, error: publicError(e, 120) });
        }
      }

      // 3. the agent earning fastest right now funds one child. Ranking by this epoch's result
      // (not lifetime) lets a profitable child outrun its parent; an agent that just gave birth rests one epoch.
      const parents = living
        .filter((s) => !s.uncertain && s.lifetime.operatingProfit > 0n && s.epoch.operatingProfit > 0n)
        .filter((s) => this.fleet.store.get(`last-birth-epoch:${s.label}`) !== String(n - 1))
        .sort((a, b) => cmp(b.epoch.operatingProfit, a.epoch.operatingProfit) || cmp(b.lifetime.operatingProfit, a.lifetime.operatingProfit));
      if (!parents.length) noBirth = living.some((s) => s.epoch.operatingProfit > 0n) ? "the agents that earned this epoch are still at a loss over their lifetime, or resting after a birth" : "no agent earned more than it cost this epoch";
      else if (living.length >= this.cfg.MAX_ALIVE) noBirth = `the fleet is full (${this.cfg.MAX_ALIVE} alive)`;
      if (parents.length && living.length < this.cfg.MAX_ALIVE) {
        const p = parents[0]!;
        const prt = this.fleet.runtime(p.label)!;
        try {
          const seed = await this.childSeed(prt, p);
          if (!seed) noBirth = `${p.label} earned most this epoch, but its surplus after reserve cannot fund a viable child`;
          if (seed) {
            this.fleet.store.set(`last-birth-epoch:${p.label}`, String(n)); // before any money moves
            const child = await this.birth({
              genome: mutate(prt.row.genome),
              generation: prt.row.generation + 1,
              parent: prt,
              seed,
              reason: `offspring of ${p.label}: epoch result $${fmt(p.epoch.operatingProfit)}`,
            });
            actions.push({ kind: "birth", label: child.label, why: `child of ${p.label}` });
          }
        } catch (e) {
          failures.push({ step: "birth", label: p.label, error: publicError(e, 120) });
        }
      }

      // 3b. "never topped up", checked the same way the public verifier does it
      try {
        const history = await readFleet(this.fleet.mirror, this.fleetTopic);
        const booked = new Set<string>();
        for (const row of this.fleet.store.listAgents()) {
          if (!row.booksTopic) continue;
          const b = await rebuildBooks(this.fleet.mirror, {
            agent: row.label, accountId: row.accountId, evm: row.evm, topicId: row.booksTopic, baseRpc: this.cfg.BASE_RPC,
            usdcTokenId: this.cfg.net.usdc.tokenId, classify: (x: string) => classifyPayer(this.fleet, x),
          });
          for (const e of b.entries) if (e.entry.kind === "revenue" && e.verdict === "verified" && (e.chainClass === "external" || e.chainClass === "demo")) booked.add(toMirrorTxId(e.entry.txRef));
        }
        const inflows = await findTopUps(this.fleet.mirror, history, booked, new Set([this.cfg.HEDERA_NETWORK === "mainnet" ? "0.0.10571514" : "0.0.7162784"]), new Set(SAUCERSWAP_V2[this.cfg.HEDERA_NETWORK]), this.cfg.net.usdc.tokenId);
        const { material: tops, dust } = splitDust(inflows);
        let micros = 0n;
        for (const t of tops) micros += t.asset === "HBAR" ? await tinybarToMicros(BigInt(t.amount)) : BigInt(t.amount);
        this.fleet.store.set("topups", JSON.stringify({ count: tops.length, micros: micros.toString(), checkedAt: new Date().toISOString(), txs: tops.slice(0, 10).map((t) => t.tx), dustCount: dust.length }));
      } catch (e) {
        failures.push({ step: "top-up-check", label: "fleet", error: publicError(e, 120) });
      }

      // 4. within-life adaptation: every surviving merchant reviews its price (and pays for the thought)
      for (const s of living) {
        const rt = this.fleet.runtime(s.label);
        if (rt?.row.genome.species !== "merchant") continue;
        await this.fleet
          .withLock(s.label, () => this.reviewPrice(rt, s, standings))
          .catch((e) => failures.push({ step: "price-review", label: s.label, error: publicError(e, 120) }));
      }
    } finally {
      const report = {
        epoch: n,
        since,
        at: startedAt,
        standings: standings.map(serialize),
        actions,
        noBirth: actions.some((a) => a.kind === "birth") ? null : noBirth,
        failures,
        alive: this.fleet.alive().map((a) => a.label),
      };
      const hcs = await this.announce("epoch", {
        epoch: n,
        since,
        actions,
        noBirth: report.noBirth,
        alive: report.alive,
        failures: failures.length,
        standings: report.standings.map(compact),
      }).catch(() => null);
      this.fleet.store.addEpoch(n, report, hcs?.txId ?? null);
      // the next window starts where this one's measurements started: nothing falls between epochs
      this.fleet.store.set("last-epoch-at", startedAt);
    }
    return this.fleet.store.epochs().at(-1)!.report as Record<string, unknown>;
  }

  /** A parent can afford a child only out of what it has earned, after keeping its own reserve. */
  private async childSeed(prt: AgentRuntime, s: AgentStanding): Promise<Seed | null> {
    const g = prt.row.genome;
    const reserve = g.species === "merchant" ? g.reserveRatio : 0.5;
    const surplus = s.equityMicros - BigInt(Math.round(Number(s.equityMicros) * reserve));
    const budget = min(surplus, MAX_CHILD_SEED_MICROS);
    if (budget < MIN_CHILD_SEED_MICROS) return null;

    const bal = await this.fleet.mirror.balances(prt.row.accountId);
    const baseBal = await this.baseMoney.usdcBalance(prt.row.evm);
    // a child needs fee money in HBAR (account, USDC association, books topic, its first messages)
    const hbarUsd = BigInt(process.env.CHILD_HBAR_MICROS ?? "200000"); // $0.20 on mainnet
    const hbarForChild = await microsToTinybar(hbarUsd);
    const parentHbarFloor = await microsToTinybar(BigInt(process.env.PARENT_HBAR_FLOOR_MICROS ?? "150000"));
    if (bal.hbarTinybar < hbarForChild + parentHbarFloor) return null;
    let left = budget - hbarUsd;
    const usdcCap = BigInt(TREASURY_CAP_USDC_PER_DAY) * 1_000_000n;
    const hederaUsdc = min(min((bal.tokens.get(this.cfg.net.usdc.tokenId) ?? 0n) / 2n, left), usdcCap);
    left -= hederaUsdc;
    const baseUsdc = min(baseBal / 2n, left);
    const total = hbarUsd + hederaUsdc + baseUsdc;
    if (total < MIN_CHILD_SEED_MICROS) return null;
    return { hederaTinybar: hbarForChild, hederaUsdcMicros: hederaUsdc, baseUsdcMicros: baseUsdc };
  }

  private async reviewPrice(rt: AgentRuntime, s: AgentStanding, all: AgentStanding[]): Promise<void> {
    const g = rt.row.genome as MerchantGenome;
    const peers = all
      .filter((p) => p.label !== s.label && p.species === "merchant")
      .map((p) => {
        const pg = this.fleet.store.getAgent(p.label)?.genome as MerchantGenome | undefined;
        return { label: p.label, priceMicros: pg?.priceMicros, product: pg?.product, epochRevenueMicros: p.epoch.revenueExternal.toString() };
      });
    const lo = Math.max(BOUNDS.merchant.priceMicros[0], Math.round(g.priceMicros / g.priceStep));
    const hi = Math.min(BOUNDS.merchant.priceMicros[1], Math.round(g.priceMicros * g.priceStep));
    const r = await think(
      this.fleet,
      rt,
      `Set your price per call for the next epoch. Your upstream cost is about $0.002 per call plus your own reasoning. You may move the price only within [${lo}, ${hi}] USDC micros. The decision object must be exactly {"priceMicros": <integer>}.`,
      {
        product: g.product,
        currentPriceMicros: g.priceMicros,
        epochRevenueMicros: s.epoch.revenueExternal.toString(),
        epochCostMicros: (s.epoch.vendorCosts + s.epoch.networkFees).toString(),
        lifetimeOperatingMicros: s.lifetime.operatingProfit.toString(),
        equityMicros: s.equityMicros.toString(),
        peers,
      },
      (raw) => {
        const o = raw as { priceMicros?: unknown; newPriceMicros?: unknown; price?: unknown } | null;
        const p = Number(o?.priceMicros ?? o?.newPriceMicros ?? o?.price);
        return Number.isFinite(p) ? { priceMicros: Math.round(clamp(p, lo, hi)) } : null;
      },
      { priceMicros: g.priceMicros },
    );
    const next = { ...g, priceMicros: r.decision.priceMicros };
    let ensTx: string | null = null;
    if (next.priceMicros !== g.priceMicros) {
      this.fleet.store.updateGenome(rt.row.label, next);
      ensTx = await this.naming.agentSetPrice(rt.row.label, rt.keyHex, next.priceMicros).catch(() => null);
    }
    await rt.ledger.note("price-review", {
      from: g.priceMicros,
      to: next.priceMicros,
      bounds: [lo, hi],
      usedFallback: r.usedFallback,
      reasoningPaymentTx: r.paymentTx,
      ensTx,
      rationale: r.rationale,
    });
  }
}

const fmt = (micros: bigint) => (Number(micros) / 1e6).toFixed(4);
const cmp = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);
const min = (a: bigint, b: bigint) => (a < b ? a : b);

function serialize(s: AgentStanding) {
  const big = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
  return { ...s, equityMicros: s.equityMicros.toString(), epoch: big(s.epoch), lifetime: big(s.lifetime) };
}

function compact(s: ReturnType<typeof serialize>) {
  return {
    l: s.label,
    eq: s.equityMicros,
    op: (s.lifetime as Record<string, unknown>).operatingProfit,
    rev: (s.lifetime as Record<string, unknown>).revenueExternal,
  };
}
