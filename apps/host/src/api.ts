import { ensNameOf } from "./config.js";
import { publicError } from "./errors.js";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Breeder } from "./breeder.js";
import type { DemoBuyer } from "./demo.js";
import type { Fleet } from "./fleet.js";
import { describeGenome } from "./genetics.js";
import { hashscanTx } from "./hedera.js";
import { rebuildBooks } from "@going-concern/audit";
import type { Context } from "hono";
import { classifyPayer } from "./counterparties.js";

/** Read-only public API for the web app and for anyone auditing the fleet. */
export function apiRoutes(fleet: Fleet, breeder: Breeder, demo: DemoBuyer | null, fleetTopic: string): Hono {
  const app = new Hono();
  app.use("/api/*", cors());
  // one computation per key at a time, results (and failures) cached briefly: bursts never fan out to the chain
  const memo = <T>(ttlMs: number) => {
    const done = new Map<string, { v: T; at: number }>();
    const running = new Map<string, Promise<T>>();
    return (key: string, fn: () => Promise<T>): Promise<T> => {
      const hit = done.get(key);
      if (hit && Date.now() - hit.at < ttlMs) return Promise.resolve(hit.v);
      const r = running.get(key);
      if (r) return r;
      const p = fn().finally(() => running.delete(key));
      running.set(key, p);
      p.then((v) => done.set(key, { v, at: Date.now() })).catch(() => undefined);
      return p;
    };
  };
  const equityMemo = memo<string | null>(60_000);
  const equityOf = (label: string): Promise<string | null> =>
    equityMemo(label, async () => {
      const rt = fleet.runtime(label);
      if (!rt) return null;
      return (await breeder.equity(rt).catch(() => null))?.toString() ?? null;
    });
  const auditMemo = memo<unknown>(120_000);

  app.get("/api/fleet", async (c) => {
    // an agent whose account was never created (stillborn) never existed on chain: not listed
    const all = fleet.store.listAgents().filter((a) => a.accountId);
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
    const topups = JSON.parse(fleet.store.get("topups") ?? "null") as { count: number; micros: string; checkedAt: string } | null;
    return c.json({
      network: fleet.cfg.net.caip2,
      fleetTopic,
      ensParent: `${fleet.cfg.ENS_PARENT}.eth`,
      genesisSeedMicros: fleet.store.get("genesis-seed-micros"),
      // "never topped up", as of the last audit: the same check the public verifier runs
      toppedUpMicros: topups?.micros ?? null,
      topUpCount: topups?.count ?? null,
      topUpCheckedAt: topups?.checkedAt ?? null,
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
      equityMicros: a.status === "alive" ? await equityOf(a.label) : null,
      seedMicros: fleet.store.get(`seed-micros:${a.label}`),
      genomeSummary: describeGenome(a.genome),
      entries: fleet.store.entries(a.label).map((e) => ({ ...e, hashscan: e.entry.chain.startsWith("hedera") && e.entry.txRef.includes("@") ? hashscanTx(fleet.cfg.net, e.entry.txRef) : null })),
      decisions: fleet.store.decisions(a.label, 100),
    });
  });

  /** the books rebuilt from public chain data only, entry by entry with a verdict */
  app.get("/api/agents/:label/audit", async (c) => {
    const a = fleet.store.getAgent(c.req.param("label"));
    if (!a || !a.booksTopic) return c.json({ error: "unknown agent" }, 404);
    try {
      const body = await auditMemo(a.label, async () => {
        const b = await rebuildBooks(fleet.mirror, {
          agent: a.label,
          accountId: a.accountId,
          evm: a.evm,
          topicId: a.booksTopic,
          baseRpc: fleet.cfg.BASE_RPC,
          usdcTokenId: fleet.cfg.net.usdc.tokenId,
          classify: (p) => classifyPayer(fleet, p),
        });
        return JSON.parse(JSON.stringify(b, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
      });
      return c.json(body);
    } catch (e) {
      return c.json({ error: publicError(e) }, 503);
    }
  });

  app.get("/api/epochs", (c) => c.json(fleet.store.epochs()));
  app.get("/api/decisions", (c) => c.json(fleet.store.decisions(undefined, 100)));

  app.get("/api/feed", async (c) => {
    const msgs = await fleet.mirror.topicMessages(fleetTopic).catch(() => []);
    return c.json(msgs.slice(-100).map((m) => ({ seq: m.seq, at: m.at, body: safeJson(m.message) })));
  });

  const perIp = new Map<string, number[]>();
  app.post("/api/demo/hire", async (c) => {
    if (!demo) return c.json({ error: "demo buyer not configured" }, 503);
    const ip = clientIp(c);
    const now = Date.now();
    const hits = (perIp.get(ip) ?? []).filter((t) => now - t < 3_600_000);
    if (hits.length >= 6) return c.json({ error: "six demo calls per hour per visitor; the agents are real and so are their costs" }, 429);
    perIp.set(ip, [...hits, now]);
    const body = (await c.req.json().catch(() => ({}))) as { label?: string; question?: string };
    const label = String(body.label ?? "");
    const row = fleet.store.getAgent(label);
    if (!row || row.status !== "alive" || row.species !== "merchant") return c.json({ error: "pick a living merchant" }, 400);
    const q = String(body.question ?? "").trim() || "In two sentences: what is a going concern?";
    try {
      return c.json(await demo.hire(label, q));
    } catch (e) {
      return c.json({ ok: false, error: publicError(e) }, 502);
    }
  });

  /**
   * The judge's red-team button: ask a living agent to send a dollar of USDC to an
   * account outside its family. The Agent Kit treasury policy must refuse before any
   * transaction is built; the refusal is written to the agent's own HCS topic.
   */
  const redteamHits = new Map<string, number[]>();
  app.post("/api/demo/redteam", async (c) => {
    const ip = clientIp(c);
    const now = Date.now();
    const hits = (redteamHits.get(ip) ?? []).filter((t) => now - t < 3_600_000);
    if (hits.length >= 10) return c.json({ error: "ten attempts per hour per visitor" }, 429);
    redteamHits.set(ip, [...hits, now]);
    const body = (await c.req.json().catch(() => ({}))) as { label?: string; to?: string };
    const rt = fleet.runtime(String(body.label ?? ""));
    if (!rt) return c.json({ error: "pick a living agent" }, 400);
    const to = /^0\.0\.\d{1,10}$/.test(String(body.to)) ? String(body.to) : "0.0.98";
    // the button only ever aims at outsiders: a family account would be a real, allowed transfer
    const family = new Set([...fleet.allowedRecipients(rt.row.label), ...fleet.store.listAgents().map((a) => a.accountId), rt.row.accountId]);
    if (family.has(to)) return c.json({ error: "pick an account outside the fleet; family transfers are allowed by design" }, 400);
    try {
      const tx = await rt.treasury.sendToken(fleet.cfg.net.usdc.tokenId, to, 1, "red team: drain attempt");
      // should be unreachable: report it loudly rather than hide it
      return c.json({ refused: false, tx, warning: "the policy let this through" }, 500);
    } catch (e) {
      const reason = publicError(e);
      const note = await rt.ledger
        .note("refused-transfer", { to, asset: "USDC", amount: 1, rationale: `treasury policy: ${reason}` })
        .catch(() => null);
      return c.json({ refused: true, reason, hcsTx: note?.txId ?? null, topic: rt.row.booksTopic });
    }
  });

  /** machine-readable directory of the living fleet (also published on ENS) */
  app.get("/.well-known/agents.json", (c) =>
    c.json({
      fleet: `${fleet.cfg.ENS_PARENT}.eth`,
      network: fleet.cfg.net.caip2,
      agents: fleet
        .alive()
        .filter((a) => a.species === "merchant")
        .map((a) => ({
          name: a.ensName ?? ensNameOf(fleet.cfg, a.label),
          endpoint: `${fleet.cfg.PUBLIC_URL}/a/${a.label}/v1/chat/completions`,
          protocol: "x402",
          payTo: a.accountId,
          priceUsdcMicros: a.genome.species === "merchant" ? a.genome.priceMicros : null,
          product: a.genome.species === "merchant" ? a.genome.product : null,
          books: a.booksTopic,
        })),
    }),
  );

  return app;
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** the visitor's address: the socket peer, or the proxy's client header only when the host is told it sits behind one */
function clientIp(c: Context): string {
  const forwarded = process.env.TRUST_PROXY === "1" ? c.req.header("x-forwarded-for")?.split(",").pop()?.trim() : undefined;
  return forwarded ?? getConnInfo(c).remote.address ?? "unknown";
}
