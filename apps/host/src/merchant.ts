import { publicError } from "./errors.js";
import { Hono } from "hono";
import { Transaction } from "@hiero-ledger/sdk";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactHederaScheme } from "@x402/hedera/exact/server";
import type { MerchantGenome } from "@going-concern/core";
import type { Fleet } from "./fleet.js";
import { microsToTinybar, tinybarToMicros } from "@going-concern/audit";
import { UpstreamRefused, type ChatMessage } from "./upstream.js";
import { liveDefiContext } from "./products.js";
import { classifyPayer } from "./counterparties.js";

const MAX_INPUT_CHARS = 12_000;

/**
 * The merchant species: every live merchant sells chat completions at its own
 * price, to its own Hedera account, under /a/<label>/v1/chat/completions.
 * Payment is verified before the work and settled after it, so a failed answer
 * is never charged.
 */
export function merchantRoutes(fleet: Fleet): Hono {
  const { cfg } = fleet;
  const facilitator = new HTTPFacilitatorClient({ url: cfg.net.facilitator });
  const resourceServer = new x402ResourceServer(facilitator).register(cfg.net.caip2, new ExactHederaScheme());

  resourceServer.onAfterSettle(async (ctx) => {
    const payTo = String(ctx.requirements.payTo);
    const agent = fleet.store.listAgents().find((a) => a.accountId === payTo);
    if (!agent) return;
    const rt = fleet.runtime(agent.label, { allowDying: true });
    if (!rt) return;
    const txRef = typeof ctx.result.transaction === "string" ? ctx.result.transaction : "";
    if (!txRef) return; // nothing settled, nothing to book
    const asset = String(ctx.requirements.asset);
    const amount = BigInt(String(ctx.result.amount ?? ctx.requirements.amount));
    const payer = String(ctx.result.payer ?? "unknown");
    const usdMicros = asset === "0.0.0" ? await tinybarToMicros(amount).catch(() => 0n) : amount;
    // persisted to the outbox before the HCS write: a settled sale is never lost, the flusher retries
    await rt.ledger.write(
      fleet.entry(rt, {
        kind: "revenue",
        category: "inference-sale",
        amount: amount.toString(),
        asset:
          asset === "0.0.0"
            ? { kind: "hbar" }
            : { kind: "hts", tokenId: cfg.net.usdc.tokenId, decimals: 6, symbol: "USDC" },
        chain: cfg.net.caip2,
        txRef,
        counterparty: payer,
        counterpartyClass: classifyPayer(fleet, payer),
        usdMicros: usdMicros.toString(),
      }),
    ).catch(() => undefined);
  });

  const priceFor = (label: string): MerchantGenome | null => fleet.merchantGenome(label);
  const labelOf = (path: string): string => path.split("/")[2] ?? "";

  const app = new Hono();
  // a dead, dying or unknown agent answers 410 before any payment is quoted
  app.use("/a/:label/v1/chat/completions", async (c, next) => {
    const row = fleet.store.getAgent(c.req.param("label"));
    if (!row || row.status !== "alive" || row.genome.species !== "merchant") return c.json({ error: "this agent is not trading" }, 410);
    return next();
  });
  // replay guard: a signed payment can buy exactly one answer, even while its settlement is still in flight;
  // and one payer can have at most two answers in progress, so a balance cannot be "spent" many times at once
  const seen = new Map<string, number>();
  const worked = new WeakSet<Request>();
  const inflight = new Map<string, number>();
  app.use("/a/:label/v1/chat/completions", async (c, next) => {
    const sig = c.req.header("PAYMENT-SIGNATURE") ?? c.req.header("X-PAYMENT");
    if (!sig) return next();
    const now = Date.now();
    for (const [k, t] of seen) if (now - t > 15 * 60_000) seen.delete(k);
    // key on the payment's identity on Hedera: the signed transaction's id (payer + valid start).
    // The network itself never accepts the same id twice, so neither do we.
    let h: string;
    let payerId: string;
    try {
      const p = decodePaymentSignatureHeader(sig) as { payload?: { transaction?: unknown } };
      if (typeof p.payload?.transaction !== "string") throw new Error("no transaction");
      const tx = Transaction.fromBytes(Buffer.from(p.payload.transaction, "base64"));
      if (!tx.transactionId?.accountId) throw new Error("no transaction id");
      h = tx.transactionId.toString();
      payerId = tx.transactionId.accountId.toString();
    } catch {
      return c.json({ error: "malformed payment header" }, 400);
    }
    if (seen.has(h)) return c.json({ error: "this payment was already used" }, 409);
    if ((inflight.get(payerId) ?? 0) >= 2) return c.json({ error: "two answers already in progress for this payer" }, 429);
    seen.set(h, now);
    inflight.set(payerId, (inflight.get(payerId) ?? 0) + 1);
    try {
      await next();
    } finally {
      const left = (inflight.get(payerId) ?? 1) - 1;
      if (left <= 0) inflight.delete(payerId);
      else inflight.set(payerId, left);
    }
    // released only when the payment was rejected before any paid work started;
    // once the agent has bought upstream inference for this payment, the id stays spent
    if (c.res.status >= 400 && !worked.has(c.req.raw)) seen.delete(h);
  });
  app.use(
    paymentMiddleware(
      {
        "POST /a/:label/v1/chat/completions": {
          description: "Chat completion sold by a Going Concern agent",
          mimeType: "application/json",
          accepts: [
            {
              scheme: "exact",
              network: cfg.net.caip2,
              payTo: (ctx) => accountOrThrow(fleet, labelOf(ctx.path)),
              price: (ctx) => {
                const g = priceFor(labelOf(ctx.path));
                if (!g) throw new Error("no such merchant");
                return { asset: cfg.net.usdc.tokenId, amount: String(g.priceMicros) };
              },
              maxTimeoutSeconds: 120,
            },
            {
              scheme: "exact",
              network: cfg.net.caip2,
              payTo: (ctx) => accountOrThrow(fleet, labelOf(ctx.path)),
              price: async (ctx) => {
                const g = priceFor(labelOf(ctx.path));
                if (!g) throw new Error("no such merchant");
                return { asset: "0.0.0", amount: (await microsToTinybar(BigInt(g.priceMicros))).toString() };
              },
              maxTimeoutSeconds: 120,
            },
          ],
        },
      },
      resourceServer,
    ),
  );

  app.post("/a/:label/v1/chat/completions", async (c) => {
    const label = c.req.param("label");
    const rt = fleet.runtime(label);
    const g = fleet.merchantGenome(label);
    if (!rt || !g) return c.json({ error: "this agent is no longer trading" }, 410);

    const body = (await c.req.json().catch(() => null)) as { messages?: ChatMessage[]; max_tokens?: number } | null;
    const messages = sanitize(body?.messages);
    if (!messages) return c.json({ error: "messages must be a non-empty array of {role, content}" }, 400);
    const asked = Number(body?.max_tokens);
    const maxTokens = Number.isFinite(asked) ? Math.min(Math.max(1, Math.floor(asked)), g.maxTokens) : g.maxTokens;
    // the judge button pays from a builder wallet; its upstream cost is kept out of the agent's operating result, like its revenue
    const isDemo = c.req.header("x-gc-demo") === fleet.demoSecret;

    const system = await systemPrompt(label, g);
    worked.add(c.req.raw);
    let out: Awaited<ReturnType<typeof rt.upstream>>;
    try {
      out = await rt.upstream(g.upstream, [{ role: "system", content: system }, ...messages], maxTokens);
    } catch (e) {
      // no answer, no charge: a non-2xx response means the payment is never settled
      const reason = e instanceof UpstreamRefused ? "upstream payment refused by the agent's spend policy" : "upstream failed";
      void rt.ledger.note("upstream-failure", { reason, detail: publicError(e) }).catch(() => undefined);
      return c.json({ error: reason }, 502);
    }
    // the answer exists and the vendor is paid: book the cost (queued if HCS hiccups) and sell the answer either way
    void rt.ledger
      .write(
        fleet.entry(rt, {
          kind: "cost",
          category: isDemo ? "upstream-inference-demo" : "upstream-inference",
          amount: out.paidMicros.toString(),
          asset: { kind: "erc20", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, symbol: "USDC" },
          chain: "eip155:8453",
          txRef: out.paymentTx ?? "unconfirmed",
          counterparty: out.vendor,
          counterpartyClass: "vendor",
          usdMicros: out.paidMicros.toString(),
        }),
      )
      .catch(() => undefined);
    return c.json({
      id: `gc-${label}-${Date.now()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: rt.row.ensName ?? label,
      choices: [{ index: 0, message: { role: "assistant", content: out.content }, finish_reason: "stop" }],
      usage: out.usage,
      x_going_concern: { agent: label, upstream: out.model, upstream_payment: out.paymentTx },
    });
  });

  return app;
}

function accountOrThrow(fleet: Fleet, label: string): string {
  const row = fleet.store.getAgent(label);
  if (!row || row.status !== "alive" || row.genome.species !== "merchant") throw new Error("no such merchant");
  return row.accountId;
}

function sanitize(m: unknown): ChatMessage[] | null {
  if (!Array.isArray(m) || m.length === 0 || m.length > 40) return null;
  let chars = 0;
  const out: ChatMessage[] = [];
  for (const x of m) {
    if (!x || typeof x !== "object") return null;
    const role = (x as { role?: unknown }).role;
    const content = (x as { content?: unknown }).content;
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") return null;
    chars += content.length;
    out.push({ role, content });
  }
  return chars <= MAX_INPUT_CHARS ? out : null;
}

async function systemPrompt(label: string, g: MerchantGenome): Promise<string> {
  const who = `You are ${label}, an independent agent that sells answers to other agents. Be precise and brief.`;
  if (g.product === "defi-brief") {
    return `${who}\nYou specialise in Hedera DeFi. Live market context (SaucerSwap, fetched now):\n${await liveDefiContext()}`;
  }
  if (g.product === "hedera-explainer") {
    return `${who}\nYou specialise in explaining Hedera accounts, tokens, HCS topics and transactions in plain language.`;
  }
  return who;
}
