import { publicError } from "./errors.js";
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import type { MerchantGenome } from "@going-concern/core";

/** Base mainnet USDC: the only asset an agent will spend upstream */
export const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const BASE = "eip155:8453";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface UpstreamResult {
  content: string;
  model: string;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  /** what the agent paid, in USDC micros, and the Base tx that proves it */
  paidMicros: bigint;
  paymentTx: `0x${string}` | null;
  vendor: string;
}

interface Vendor {
  host: string;
  url: string;
  model: string;
}

const VENDORS: Record<MerchantGenome["upstream"], Vendor> = {
  "telnyx/llama-3.3-70b": {
    host: "x402.telnyx.com",
    url: "https://x402.telnyx.com/v1/chat/completions/_t/llama-3.3-70b",
    model: "meta-llama/Llama-3.3-70B-Instruct",
  },
  "blockrun/gpt-4o-mini": {
    host: "blockrun.ai",
    url: "https://blockrun.ai/api/v1/chat/completions",
    model: "openai/gpt-4o-mini",
  },
};

export class UpstreamRefused extends Error {}

/**
 * Buys inference with the agent's own key on Base. Hard guardrails sit in the
 * payment policy, not in a prompt: exact scheme only, Base USDC only, and a
 * per-call ceiling. Anything else is refused before a signature is produced.
 */
export function makeUpstream(agentKeyHex: `0x${string}`, maxPerCallMicros: bigint) {
  const account = privateKeyToAccount(agentKeyHex);

  return async function chat(
    upstream: MerchantGenome["upstream"],
    messages: ChatMessage[],
    maxTokens: number,
  ): Promise<UpstreamResult> {
    const v = VENDORS[upstream];
    // one client per call so the amount we agreed to pay is never mixed up between concurrent calls
    let agreedMicros = 0n;
    const client = new x402Client().register(BASE, new ExactEvmScheme(account));
    client.registerPolicy((_version, accepts) =>
      accepts.filter(
        (r) =>
          r.scheme === "exact" &&
          r.network === BASE &&
          r.asset.toLowerCase() === BASE_USDC.toLowerCase() &&
          BigInt(r.amount) <= maxPerCallMicros,
      ),
    );
    client.onAfterPaymentCreation(async (ctx) => {
      agreedMicros = BigInt(ctx.selectedRequirements.amount);
    });
    const paidFetch = wrapFetchWithPayment(fetch, client);
    let res: Response;
    try {
      res = await paidFetch(v.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ model: v.model, messages, max_tokens: maxTokens, temperature: 0.4 }),
      });
    } catch (e) {
      throw new UpstreamRefused(`upstream payment refused or failed: ${publicError(e)}`);
    }
    if (!res.ok) throw new Error(`upstream ${v.host} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const body = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
      model?: string;
      usage?: UpstreamResult["usage"];
    };
    const header = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
    let paymentTx: `0x${string}` | null = null;
    let paidMicros = agreedMicros;
    if (header) {
      const decoded = decodePaymentResponseHeader(header) as { transaction?: string; success?: boolean; amount?: string };
      if (decoded.transaction?.startsWith("0x")) paymentTx = decoded.transaction as `0x${string}`;
      if (decoded.amount) paidMicros = BigInt(decoded.amount);
    }
    return {
      content: body.choices?.[0]?.message?.content ?? "",
      model: body.model ?? v.model,
      usage: body.usage,
      paidMicros,
      paymentTx,
      vendor: v.host,
    };
  };
}

export type UpstreamChat = ReturnType<typeof makeUpstream>;

export function vendorOf(upstream: MerchantGenome["upstream"]): Vendor {
  return VENDORS[upstream];
}

/**
 * Testnet only: when an agent has no Base USDC (a testnet fleet), it can still
 * answer through a sandbox endpoint paid by the operator. Every such cost is
 * booked as "sandbox", never verified, and the host refuses this mode on mainnet.
 */
export function makeSandboxUpstream(apiKey: string, model = "mistral-small-3-2-24b-instruct"): UpstreamChat {
  return async (_upstream, messages, maxTokens) => {
    const res = await fetch("https://api.venice.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages, max_tokens: Math.min(maxTokens, 400), temperature: 0.4 }),
    });
    if (!res.ok) throw new Error(`sandbox upstream answered ${res.status}`);
    const body = (await res.json()) as { choices?: { message?: { content?: string } }[]; usage?: UpstreamResult["usage"] };
    return { content: body.choices?.[0]?.message?.content ?? "", model, usage: body.usage, paidMicros: 0n, paymentTx: null, vendor: "sandbox" };
  };
}
