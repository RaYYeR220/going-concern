import { publicError } from "./errors.js";
import {
  AccountBalanceQuery,
  AccountDeleteTransaction,
  AccountId,
  PrivateKey,
  TokenDissociateTransaction,
  TokenId,
} from "@hiero-ledger/sdk";
import type { Genome, MerchantGenome } from "@going-concern/core";
import { rebuildBooks, type Books } from "@going-concern/audit";
import type { BaseMoney } from "./base.js";
import type { AgentRuntime, Fleet } from "./fleet.js";
import { describeGenome, GENESIS, mutate, nextLabel, BOUNDS } from "./genetics.js";
import {
  clientFor,
  createAgentAccount,
  createBooksTopic,
  evmAddressOf,
  submitToTopic,
  transferHbar,
  transferToken,
  type KeyedAccount,
} from "./hedera.js";
import { microsToTinybar, tinybarToMicros } from "@going-concern/audit";
import type { AgentRow } from "./store.js";
import { clamp, think } from "./think.js";
import { registerBuilderAccount } from "./counterparties.js";
import { ESTATE_MEMO } from "./treasury.js";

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

export interface AgentStanding {
  label: string;
  species: string;
  generation: number;
  ageEpochs: number;
  equityMicros: bigint;
  epoch: Pick<Books, "revenueExternal" | "revenueDemo" | "vendorCosts" | "networkFees" | "operatingProfit" | "unverified">;
  lifetime: Pick<Books, "revenueExternal" | "revenueDemo" | "vendorCosts" | "networkFees" | "operatingProfit" | "unverified" | "externalPayers">;
}

export const MIN_ALIVE = 2;
const INSOLVENCY_FLOOR_MICROS = 250_000n; // $0.25: below this an agent cannot pay for another epoch of thinking + fees

/**
 * The breeder runs the going-concern audit. It never adds money after genesis:
 * children are funded by their parents, and capital released by a death goes
 * to the parent (or back to the breeder's recycled pool if the parent is dead).
 */
export class Breeder {
  constructor(
    private readonly fleet: Fleet,
    private readonly breeder: KeyedAccount,
    private readonly baseMoney: BaseMoney,
    private readonly naming: NamingPort,
    private readonly maker: MakerPort,
    private readonly fleetTopic: string,
  ) {}

  private get cfg() {
    return this.fleet.cfg;
  }

  private announce(kind: string, body: Record<string, unknown>) {
    const client = clientFor(this.cfg.HEDERA_NETWORK, this.breeder);
    const msg = JSON.stringify({ v: 1, t: kind, at: new Date().toISOString(), ...body });
    return submitToTopic(client, this.fleetTopic, this.breeder.key, msg).finally(() => client.close());
  }

  // ---------------------------------------------------------------- births
  async birth(opts: {
    genome: Genome;
    generation: number;
    parent: AgentRuntime | null; // null = funded by the breeder (genesis or recycled capital)
    seed: Seed;
    reason: string;
  }): Promise<AgentRow> {
    const { genome, generation, parent, seed } = opts;
    const used = new Set(this.fleet.store.listAgents().map((a) => a.label));
    const label = nextLabel(generation, used);
    const key = PrivateKey.generateECDSA();
    const keyHex = `0x${key.toStringRaw()}` as `0x${string}`;
    const evm = evmAddressOf(key);
    const funder: KeyedAccount = parent ? parent.account : this.breeder;
    const funderClient = clientFor(this.cfg.HEDERA_NETWORK, funder);
    try {
      // a parent pays only for the account itself here; the rest of the seed moves through its treasury policy below
      const openingTinybar = parent ? (seed.hederaTinybar < 100_000_000n ? seed.hederaTinybar : 100_000_000n) : seed.hederaTinybar;
      const created = await createAgentAccount(funderClient, key, openingTinybar, `going concern ${label}`);
      const self: KeyedAccount = { accountId: created.accountId, key, evmAddress: evm };
      const selfClient = clientFor(this.cfg.HEDERA_NETWORK, self);
      const topic = await createBooksTopic(selfClient, key, `going concern books ${label}`);
      selfClient.close();

      const row: AgentRow = {
        label,
        generation,
        parent: parent?.row.label ?? null,
        species: genome.species,
        genome,
        evm,
        accountId: created.accountId,
        booksTopic: topic.topicId,
        status: "alive",
        bornAt: new Date().toISOString(),
        diedAt: null,
        causeOfDeath: null,
        ensName: null,
      };
      this.fleet.store.insertAgent(row, keyHex);

      const capitalTxs: { chain: string; tx: string; what: string; amount: bigint }[] = [
        { chain: this.cfg.net.caip2, tx: created.txId, what: "account+hbar", amount: openingTinybar },
      ];
      const restTinybar = seed.hederaTinybar - openingTinybar;
      if (parent && restTinybar > 0n) {
        const tx = await parent.treasury.sendHbar(created.accountId, Number(restTinybar) / 1e8, `seed ${label}`);
        capitalTxs.push({ chain: this.cfg.net.caip2, tx, what: "hbar", amount: restTinybar });
      }
      if (seed.hederaUsdcMicros > 0n) {
        const tx = parent
          ? await parent.treasury.sendToken(this.cfg.net.usdc.tokenId, created.accountId, Number(seed.hederaUsdcMicros) / 1e6, `seed ${label}`)
          : await transferToken(funderClient, funder, created.accountId, this.cfg.net.usdc.tokenId, seed.hederaUsdcMicros, `seed ${label}`);
        capitalTxs.push({ chain: this.cfg.net.caip2, tx, what: "usdc", amount: seed.hederaUsdcMicros });
      }
      if (seed.baseUsdcMicros > 0n) {
        const tx = parent
          ? await this.baseMoney.sendWithAuthorization(parent.keyHex, evm, seed.baseUsdcMicros)
          : await this.baseMoney.sendFromRelayer(evm, seed.baseUsdcMicros);
        capitalTxs.push({ chain: "eip155:8453", tx, what: "base-usdc", amount: seed.baseUsdcMicros });
      }

      const rt = this.fleet.runtime(label)!;
      const seedUsd =
        (await tinybarToMicros(seed.hederaTinybar)) + seed.hederaUsdcMicros + seed.baseUsdcMicros;
      for (const c of capitalTxs) {
        await rt.ledger.write(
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
            usdMicros: "0",
            note: c.what,
          }),
        );
      }
      if (parent) {
        await parent.ledger.note("fund-child", {
          child: label,
          childAccount: created.accountId,
          seedUsdMicros: seedUsd.toString(),
          txs: capitalTxs,
        });
      }

      try {
        const ens = await this.naming.spawn(row, `${this.cfg.PUBLIC_URL}/a/${label}/v1/chat/completions`);
        this.fleet.store.setEnsName(label, ens.name);
      } catch (e) {
        await rt.ledger.note("ens-spawn-failed", { rationale: publicError(e, 300) });
      }

      await this.announce("birth", {
        label,
        generation,
        parent: row.parent,
        species: genome.species,
        genome,
        genomeSummary: describeGenome(genome),
        account: created.accountId,
        evm,
        books: topic.topicId,
        seedUsdMicros: seedUsd.toString(),
        reason: opts.reason,
      });
      return row;
    } finally {
      funderClient.close();
    }
  }

  async genesis(seedFor: (g: Genome) => Seed): Promise<AgentRow[]> {
    registerBuilderAccount(this.fleet, this.breeder.accountId, "builder");
    const out: AgentRow[] = [];
    for (const g of GENESIS) out.push(await this.birth({ genome: g, generation: 0, parent: null, seed: seedFor(g), reason: "genesis" }));
    this.fleet.store.set("genesis-at", new Date().toISOString());
    return out;
  }

  // ---------------------------------------------------------------- deaths
  async death(label: string, cause: string): Promise<void> {
    const rt = this.fleet.runtime(label);
    if (!rt) return;
    const parentRt = rt.row.parent ? this.fleet.runtime(rt.row.parent) : null;
    const heir: KeyedAccount = parentRt ? parentRt.account : this.breeder;
    const heirEvm = parentRt ? parentRt.row.evm : this.breeder.evmAddress;

    if (rt.row.species === "maker") await this.maker.close(rt).catch(() => undefined);

    // Base float first: signed by the dying agent, relayed by the breeder
    const baseLeft = await this.baseMoney.usdcBalance(rt.row.evm);
    let baseTx: string | null = null;
    if (baseLeft > 0n) baseTx = await this.baseMoney.sendWithAuthorization(rt.keyHex, heirEvm, baseLeft);

    // Hedera: hand every fungible token to the heir, dissociate, then delete the account so the remaining HBAR goes to the heir
    const bal = await new AccountBalanceQuery().setAccountId(AccountId.fromString(rt.account.accountId)).execute(rt.client);
    const tokens = new Map<string, bigint>();
    for (const [tid, amt] of bal.tokens ?? new Map()) tokens.set(tid.toString(), BigInt(amt.toString()));
    const estateTxs: { token: string; amount: string; tx: string }[] = [];
    for (const [tid, amt] of tokens) {
      if (amt <= 0n) continue;
      const tx =
        tid === this.cfg.net.usdc.tokenId
          ? await rt.treasury.sendToken(tid, heir.accountId, Number(amt) / 1e6, `${ESTATE_MEMO}${label}`)
          : await transferToken(rt.client, rt.account, heir.accountId, tid, amt, `estate of ${label}`);
      estateTxs.push({ token: tid, amount: amt.toString(), tx });
    }

    await rt.ledger.note("obituary", {
      cause,
      heir: heir.accountId,
      estate: estateTxs.length,
      rationale: `going-concern audit failed: ${cause}`,
    });

    if (tokens.size) {
      const dis = await new TokenDissociateTransaction()
        .setAccountId(AccountId.fromString(rt.account.accountId))
        .setTokenIds([...tokens.keys()].map((t) => TokenId.fromString(t)))
        .freezeWith(rt.client)
        .sign(rt.key);
      await (await dis.execute(rt.client)).getReceipt(rt.client);
    }
    const del = await new AccountDeleteTransaction()
      .setAccountId(AccountId.fromString(rt.account.accountId))
      .setTransferAccountId(AccountId.fromString(heir.accountId))
      .freezeWith(rt.client)
      .sign(rt.key);
    const delResp = await del.execute(rt.client);
    await delResp.getReceipt(rt.client);

    let ensTxs: string[] = [];
    try {
      ensTxs = (await this.naming.prune(label)).txs;
    } catch (e) {
      ensTxs = [`prune failed: ${publicError(e, 120)}`];
    }

    this.fleet.store.markDead(label, cause, new Date().toISOString());
    this.fleet.store.setEnsName(label, null);
    this.fleet.forget(label);
    await this.announce("death", {
      label,
      cause,
      heir: heir.accountId,
      accountDeleteTx: delResp.transactionId.toString(),
      estateTxs,
      baseTx,
      ensTxs,
    });
  }

  // ---------------------------------------------------------------- the audit
  async standing(row: AgentRow, since: string): Promise<AgentStanding> {
    const rt = this.fleet.runtime(row.label)!;
    const common = { agent: row.label, accountId: row.accountId, evm: row.evm, topicId: row.booksTopic, baseRpc: this.cfg.BASE_RPC };
    const [epoch, lifetime] = await Promise.all([
      rebuildBooks(this.fleet.mirror, { ...common, since }),
      rebuildBooks(this.fleet.mirror, common),
    ]);
    const pick = (b: Books) => ({
      revenueExternal: b.revenueExternal,
      revenueDemo: b.revenueDemo,
      vendorCosts: b.vendorCosts,
      networkFees: b.networkFees,
      operatingProfit: b.operatingProfit,
      unverified: b.unverified,
    });
    const epochHours = this.cfg.EPOCH_HOURS;
    const ageEpochs = (Date.now() - Date.parse(row.bornAt)) / (epochHours * 3_600_000);
    return {
      label: row.label,
      species: row.species,
      generation: row.generation,
      ageEpochs,
      equityMicros: await this.equity(rt),
      epoch: pick(epoch),
      lifetime: { ...pick(lifetime), externalPayers: lifetime.externalPayers },
    };
  }

  async equity(rt: AgentRuntime): Promise<bigint> {
    const bal = await this.fleet.mirror.balances(rt.account.accountId);
    const hbar = await tinybarToMicros(bal.hbarTinybar);
    const usdc = bal.tokens.get(this.cfg.net.usdc.tokenId) ?? 0n;
    const baseUsdc = await this.baseMoney.usdcBalance(rt.row.evm);
    const pos = rt.row.species === "maker" ? await this.maker.positionValueMicros(rt).catch(() => 0n) : 0n;
    return hbar + usdc + baseUsdc + pos;
  }

  async epoch(): Promise<Record<string, unknown>> {
    const n = this.fleet.store.epochs().length + 1;
    const since = this.fleet.store.get("last-epoch-at") ?? this.fleet.store.get("genesis-at") ?? new Date(0).toISOString();
    const alive = this.fleet.alive();
    const standings: AgentStanding[] = [];
    for (const row of alive) standings.push(await this.standing(row, since));

    const actions: { kind: string; label: string; why: string }[] = [];

    // 1. insolvency: cannot pay for another epoch
    for (const s of standings) {
      if (s.equityMicros < INSOLVENCY_FLOOR_MICROS) {
        await this.death(s.label, `insolvent: equity $${fmt(s.equityMicros)} below the $${fmt(INSOLVENCY_FLOOR_MICROS)} floor`);
        actions.push({ kind: "death", label: s.label, why: "insolvent" });
      }
    }
    let living = standings.filter((s) => !actions.some((a) => a.label === s.label));

    // 2. the weakest loss-maker goes, if the fleet can spare it
    const mature = living.filter((s) => s.ageEpochs >= 2 && s.lifetime.operatingProfit < 0n);
    if (living.length > MIN_ALIVE && mature.length) {
      const worst = mature.sort((a, b) => cmp(a.lifetime.operatingProfit, b.lifetime.operatingProfit))[0]!;
      await this.death(worst.label, `not a going concern: lifetime operating result $${fmt(worst.lifetime.operatingProfit)} after ${worst.ageEpochs.toFixed(1)} epochs`);
      actions.push({ kind: "death", label: worst.label, why: "worst loss-maker" });
      living = living.filter((s) => s.label !== worst.label);
    }

    // 3. the agent earning fastest right now funds one child. Ranking by this epoch's result
    // (not lifetime) lets a profitable child outrun its parent; an agent that just gave birth rests one epoch.
    const parents = living
      .filter((s) => s.lifetime.operatingProfit > 0n && s.epoch.operatingProfit > 0n)
      .filter((s) => this.fleet.store.get(`last-birth-epoch:${s.label}`) !== String(n - 1))
      .sort((a, b) => cmp(b.epoch.operatingProfit, a.epoch.operatingProfit) || cmp(b.lifetime.operatingProfit, a.lifetime.operatingProfit));
    if (parents.length && living.length < this.cfg.MAX_ALIVE) {
      const p = parents[0]!;
      const prt = this.fleet.runtime(p.label)!;
      const seed = await this.childSeed(prt, p);
      if (seed) {
        const child = await this.birth({
          genome: mutate(prt.row.genome),
          generation: prt.row.generation + 1,
          parent: prt,
          seed,
          reason: `offspring of ${p.label}: lifetime operating result $${fmt(p.lifetime.operatingProfit)}`,
        });
        actions.push({ kind: "birth", label: child.label, why: `child of ${p.label}` });
        this.fleet.store.set(`last-birth-epoch:${p.label}`, String(n));
        living.push({ ...p, label: child.label });
      }
    }

    // 4. within-life adaptation: every surviving merchant reviews its price (and pays for the thought)
    for (const s of living) {
      const rt = this.fleet.runtime(s.label);
      if (rt?.row.genome.species === "merchant") await this.reviewPrice(rt, s, standings);
    }

    const report = {
      epoch: n,
      since,
      at: new Date().toISOString(),
      standings: standings.map(serialize),
      actions,
      alive: this.fleet.alive().map((a) => a.label),
    };
    const hcs = await this.announce("epoch", { epoch: n, actions, alive: report.alive, standings: report.standings.map(compact) }).catch(() => null);
    this.fleet.store.addEpoch(n, report, hcs?.txId ?? null);
    this.fleet.store.set("last-epoch-at", report.at);
    return report;
  }

  /** A parent can afford a child only out of what it has earned; it keeps its own runway. */
  private async childSeed(prt: AgentRuntime, s: AgentStanding): Promise<Seed | null> {
    const g = prt.row.genome;
    const reserve = g.species === "merchant" ? g.reserveRatio : 0.5;
    const surplus = s.equityMicros - BigInt(Math.round(Number(s.equityMicros) * reserve));
    const minChild = 1_000_000n; // $1: account, topic, fees and a first upstream float
    if (surplus < minChild) return null;
    const bal = await this.fleet.mirror.balances(prt.account.accountId);
    const baseBal = await this.baseMoney.usdcBalance(prt.row.evm);
    // a child needs only fee money in HBAR (account, books topic, its first messages); its working capital is USDC
    const hbarForChild = await microsToTinybar(200_000n); // $0.20
    const parentHbarFloor = await microsToTinybar(100_000n); // the parent keeps $0.10 of HBAR for its own fees
    if (bal.hbarTinybar < hbarForChild + parentHbarFloor) return null;
    const baseShare = baseBal / 2n;
    const usdcShare = (bal.tokens.get(this.cfg.net.usdc.tokenId) ?? 0n) / 2n;
    return { hederaTinybar: hbarForChild, hederaUsdcMicros: usdcShare, baseUsdcMicros: baseShare };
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
      `Set your price per call for the next epoch. Your upstream cost is about $0.002 per call plus your own reasoning. You may move the price only within [${lo}, ${hi}] USDC micros.`,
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
        const p = Number((raw as { priceMicros?: unknown } | null)?.priceMicros);
        return Number.isFinite(p) ? { priceMicros: Math.round(clamp(p, lo, hi)) } : null;
      },
      { priceMicros: g.priceMicros },
    );
    const next = { ...g, priceMicros: r.decision.priceMicros };
    let ensTx: string | null = null;
    if (next.priceMicros !== g.priceMicros) {
      this.fleet.store.updateGenome(rt.row.label, next);
      this.fleet.forget(rt.row.label);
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

function serialize(s: AgentStanding) {
  const big = (o: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v]));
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
