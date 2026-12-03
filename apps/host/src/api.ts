import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Breeder } from "./breeder.js";
import type { DemoBuyer } from "./demo.js";
import type { Fleet } from "./fleet.js";
import { describeGenome } from "./genetics.js";
import { hashscanTx } from "./hedera.js";
import { rebuildBooks } from "./accounts.js";

/** Read-only public API for the web app and for anyone auditing the fleet. */
export function apiRoutes(fleet: Fleet, breeder: Breeder, demo: DemoBuyer | null, fleetTopic: string): Hono {
  const app = new Hono();
  app.use("/api/*", cors());
  const equityCache = new Map<string, { v: string; at: number }>();

  const equityOf = async (label: string): Promise<string | null> => {
    const c = equityCache.get(label);
    if (c && Date.now() - c.at < 60_000) return c.v;
    const rt = fleet.runtime(label);
    if (!rt) return null;
    const v = (await breeder.equity(rt).catch(() => null))?.toString() ?? null;
    if (v) equityCache.set(label, { v, at: Date.now() });
    return v;
  };

  app.get("/api/fleet", async (c) => {
    const all = fleet.store.listAgents();
    const agents = await Promise.all(
      all.map(async (a) => ({
        label: a.label,
        ens: a.ensName,
        status: a.status,
        species: a.species,
        generation: a.generation,
        parent: a.parent,
        genome: a.genome,
        genomeSummary: describeGenome(a.genome),
        accountId: a.accountId,
        evm: a.evm,
        booksTopic: a.booksTopic,
        bornAt: a.bornAt,
        diedAt: a.diedAt,
        causeOfDeath: a.causeOfDeath,
        equityMicros: a.status === "alive" ? await equityOf(a.label) : null,
      })),
    );
    return c.json({
      network: fleet.cfg.net.caip2,
      fleetTopic,
      genesisAt: fleet.store.get("genesis-at"),
      epochHours: fleet.cfg.EPOCH_HOURS,
      lastEpochAt: fleet.store.get("last-epoch-at"),
      agents,
    });
  });

  app.get("/api/agents/:label", async (c) => {
    const a = fleet.store.getAgent(c.req.param("label"));
    if (!a) return c.json({ error: "unknown agent" }, 404);
    return c.json({
      ...a,
      genomeSummary: describeGenome(a.genome),
      entries: fleet.store.entries(a.label).map((e) => ({ ...e, hashscan: e.entry.chain.startsWith("hedera") && e.entry.txRef.includes("@") ? hashscanTx(fleet.cfg.net, e.entry.txRef) : null })),
      decisions: fleet.store.decisions(a.label, 100),
    });
  });

  /** the books rebuilt from public chain data only, entry by entry with a verdict */
  app.get("/api/agents/:label/audit", async (c) => {
    const a = fleet.store.getAgent(c.req.param("label"));
    if (!a) return c.json({ error: "unknown agent" }, 404);
    const b = await rebuildBooks(fleet.mirror, {
      agent: a.label,
      accountId: a.accountId,
      evm: a.evm,
      topicId: a.booksTopic,
      baseRpc: fleet.cfg.BASE_RPC,
    });
    return c.json(JSON.parse(JSON.stringify(b, (_k, v) => (typeof v === "bigint" ? v.toString() : v))));
  });

  app.get("/api/epochs", (c) => c.json(fleet.store.epochs()));
  app.get("/api/decisions", (c) => c.json(fleet.store.decisions(undefined, 100)));

  app.get("/api/feed", async (c) => {
    const msgs = await fleet.mirror.topicMessages(fleetTopic).catch(() => []);
    return c.json(msgs.slice(-100).map((m) => ({ seq: m.seq, at: m.at, body: safeJson(m.message) })));
  });

  app.post("/api/demo/hire", async (c) => {
    if (!demo) return c.json({ error: "demo buyer not configured" }, 503);
    const body = (await c.req.json().catch(() => ({}))) as { label?: string; question?: string };
    const label = String(body.label ?? "");
    const row = fleet.store.getAgent(label);
    if (!row || row.status !== "alive" || row.species !== "merchant") return c.json({ error: "pick a living merchant" }, 400);
    const q = String(body.question ?? "").trim() || "In two sentences: what is a going concern?";
    return c.json(await demo.hire(label, q));
  });

  return app;
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
