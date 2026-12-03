import { HieroExecutor, Maker, amountsUsd, networkConfig, toHcsMessage, type LlmAdviceResult, type MakerState } from "@going-concern/maker";
import type { MakerGenome } from "@going-concern/core";
import type { MakerPort } from "./breeder.js";
import type { AgentRuntime, Fleet } from "./fleet.js";
import { publicError } from "./errors.js";
import { think } from "./think.js";

type History = MakerState["history"];

/**
 * The maker species on SaucerSwap V2. Each tick: read the pool, the Chainlink
 * HBAR/USD feed, realised volatility and the agent's own position; propose a
 * range; ask the agent's own (paid) model for advice, clamped to the genome's
 * bounds; run the guardrails; write the full decision record to the agent's
 * HCS topic; execute through the Hiero SDK; book what moved.
 */
export function makerPort(fleet: Fleet): MakerPort {
  const makers = new Map<string, Maker>();
  const network = fleet.cfg.HEDERA_NETWORK;

  async function makerFor(rt: AgentRuntime): Promise<Maker> {
    const have = makers.get(rt.row.label);
    if (have) return have;
    const m = await Maker.create({
      network,
      agent: rt.row.label,
      account: { accountId: rt.row.accountId, evmAddress: rt.row.evm },
      executor: new HieroExecutor(networkConfig(network), rt.row.accountId, rt.keyHex.replace(/^0x/, "")),
    });
    makers.set(rt.row.label, m);
    return m;
  }

  const historyKey = (label: string) => `maker-history:${label}`;
  const loadHistory = (label: string): History =>
    JSON.parse(fleet.store.get(historyKey(label)) ?? "null") ?? { lastRebalanceAt: null, lastCollectAt: null, gasSpentUsd24h: 0 };

  async function ensureSetup(rt: AgentRuntime, m: Maker): Promise<void> {
    if (fleet.store.get(`maker-setup:${rt.row.label}`)) return;
    const plan = await m.planSetup(10n ** 12n);
    if (plan.steps.length) {
      const r = await m.run(plan.steps);
      await rt.ledger.note("maker-setup", { steps: plan.steps.map((s) => s.label), ok: r.outcomes.every((o) => o.ok) });
    }
    fleet.store.set(`maker-setup:${rt.row.label}`, new Date().toISOString());
  }

  return {
    async tick(rt) {
      const g = rt.row.genome as MakerGenome;
      const m = await makerFor(rt);
      await ensureSetup(rt, m);
      const history = loadHistory(rt.row.label);
      const state = await m.readState(g, history);
      const record = await m.decide(state, g, {
        horizonHours: fleet.cfg.EPOCH_HOURS,
        llmAdvice: async (ctx) => {
          const r = await think<{ widthBps?: number; action?: "hold" | "rebalance" | "close" }>(
            fleet,
            rt,
            "You make markets on a SaucerSwap V2 pool. Advise on range width (bps) and action. Prefer holding when expected fees do not cover rebalance costs and LVR.",
            ctx as unknown as Record<string, unknown>,
            (raw) => {
              const o = raw as { widthBps?: unknown; action?: unknown } | null;
              if (!o) return null;
              const out: { widthBps?: number; action?: "hold" | "rebalance" | "close" } = {};
              if (Number.isFinite(Number(o.widthBps))) out.widthBps = Math.round(Number(o.widthBps));
              if (o.action === "hold" || o.action === "rebalance" || o.action === "close") out.action = o.action;
              return out;
            },
            {},
          );
          return { ...r.decision, rationale: r.rationale } satisfies LlmAdviceResult;
        },
      });

      // the decision is public before anything moves
      await rt.ledger.raw("maker-decision", toHcsMessage(record)).catch(() => undefined); // queued if HCS hiccups
      fleet.store.addDecision(rt.row.label, `maker:${record.final.action}`, { final: record.final, rationale: record.rationale, econ: record.econ }, null);

      const plan = m.planFor(record, state);
      if (!plan.steps.length) return;
      try {
        const result = await m.run(plan.steps, { agent: rt.row.label, hbarUsd: state.hbarUsd });
        for (const e of result.entries) await rt.ledger.write(e).catch(() => undefined);
        const now = Math.floor(Date.now() / 1000);
        const spent = plan.estCostUsd + (history.gasSpentUsd24h ?? 0);
        fleet.store.set(
          historyKey(rt.row.label),
          JSON.stringify({
            lastRebalanceAt: ["open", "rebalance"].includes(record.final.action) ? now : history.lastRebalanceAt,
            lastCollectAt: record.final.action === "collect" ? now : history.lastCollectAt,
            gasSpentUsd24h: spent,
          } satisfies History),
        );
      } catch (e) {
        await rt.ledger.note("maker-execution-failed", { action: record.final.action, rationale: publicError(e, 300) });
      }
    },

    async close(rt) {
      const m = await makerFor(rt);
      for (const p of await m.positions()) {
        const r = await m.closePosition(p.serial, { burn: true });
        for (const e of r.entries) await rt.ledger.write(e).catch(() => undefined);
      }
      makers.delete(rt.row.label);
    },

    async positionValueMicros(rt) {
      const m = await makerFor(rt);
      const pool = await m.readPool();
      const hbarUsd = m.ctx.cost.hbarUsd;
      let usd = 0;
      for (const p of await m.positions()) usd += amountsUsd(pool, p.amount0 + p.uncollected0, p.amount1 + p.uncollected1, hbarUsd);
      return BigInt(Math.round(usd * 1e6));
    },
  };
}
