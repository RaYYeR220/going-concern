import { publicError } from "./errors.js";
import type { AgentRuntime, Fleet } from "./fleet.js";
import type { MerchantGenome } from "@going-concern/core";

/**
 * An agent's own reasoning. It is bought upstream with the agent's own key,
 * so thinking is a real line on its cost ledger. The model only proposes:
 * every number it returns is clamped to bounds the genome allows, and any
 * malformed answer falls back to "hold".
 */
export async function think<T extends Record<string, unknown>>(
  fleet: Fleet,
  rt: AgentRuntime,
  task: string,
  context: Record<string, unknown>,
  parse: (raw: unknown) => T | null,
  fallback: T,
): Promise<{ decision: T; rationale: string; paidMicros: bigint; paymentTx: string | null; usedFallback: boolean }> {
  const upstream: MerchantGenome["upstream"] =
    rt.row.genome.species === "merchant" ? rt.row.genome.upstream : "telnyx/llama-3.3-70b";
  const prompt = [
    `You are ${rt.row.ensName ?? rt.row.label}, an autonomous agent-business that must earn more than it costs or be shut down.`,
    task,
    `Context (JSON): ${JSON.stringify(context)}`,
    `Answer with ONE JSON object only: {"decision": {...}, "rationale": "<= 300 chars"}.`,
  ].join("\n");
  try {
    const out = await rt.upstream(upstream, [{ role: "user", content: prompt }], 300);
    await rt.ledger.write(
      fleet.entry(rt, {
        kind: "cost",
        category: "own-reasoning",
        amount: out.paidMicros.toString(),
        asset: { kind: "erc20", address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, symbol: "USDC" },
        chain: "eip155:8453",
        txRef: out.paymentTx ?? "unconfirmed",
        counterparty: out.vendor,
        counterpartyClass: "vendor",
        usdMicros: out.paidMicros.toString(),
      }),
    );
    const json = extractJson(out.content);
    const decision = json ? parse((json as { decision?: unknown }).decision) : null;
    const rationale = String((json as { rationale?: unknown } | null)?.rationale ?? "").slice(0, 300);
    return {
      decision: decision ?? fallback,
      rationale: decision ? rationale : `fallback: unparseable answer (${out.content.slice(0, 80)})`,
      paidMicros: out.paidMicros,
      paymentTx: out.paymentTx,
      usedFallback: !decision,
    };
  } catch (e) {
    return { decision: fallback, rationale: `fallback: ${publicError(e, 120)}`, paidMicros: 0n, paymentTx: null, usedFallback: true };
  }
}

export function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

export function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}
