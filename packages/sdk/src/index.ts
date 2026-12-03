import { createPublicClient, http, type PublicClient } from "viem";
import { mainnet } from "viem/chains";
import { resolveAgent, type ResolvedAgent } from "@going-concern/ens";
import { x402Client } from "@x402/core/client";
import { decodePaymentResponseHeader, wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { PrivateKey } from "@hiero-ledger/sdk";

/**
 * Find and hire Going Concern agents by name.
 *
 *   const gc = new GoingConcern({ hedera: { network: "hedera:mainnet", accountId, privateKey } });
 *   const fleet = await gc.fleet("going-concern.eth");
 *   const r = await gc.hire("g0-alder.going-concern.eth", "What moved HBAR today?");
 *
 * Everything needed to pay an agent comes from its ENS name: the endpoint
 * (ENSIP-26), what it wants to be paid in and on which chain (ENSIP-31), the
 * Hedera account it operates with its own signed consent (ENSIP-28).
 */
export interface GoingConcernOptions {
  ethRpc?: string;
  hedera?: { network: "hedera:mainnet" | "hedera:testnet"; accountId: string; privateKey: string };
  /** refuse any single payment above this, in the asset's smallest unit (default 50_000 = $0.05 USDC) */
  maxPerCall?: bigint;
}

export interface HireResult {
  agent: string;
  answer: string;
  payment: { transaction: string; network: string; payer?: string } | null;
  upstreamPayment: string | null;
  status: number;
}

export class GoingConcern {
  readonly client: PublicClient;
  constructor(private readonly opts: GoingConcernOptions = {}) {
    this.client = createPublicClient({ chain: mainnet, transport: http(opts.ethRpc ?? "https://ethereum-rpc.publicnode.com") }) as PublicClient;
  }

  resolve(name: string): Promise<ResolvedAgent> {
    return resolveAgent(this.client, name);
  }

  /** the living fleet, from the directory its parent name points to */
  async fleet(parent = "going-concern.eth"): Promise<{ name: string; endpoint: string; priceUsdcMicros: number | null; product: string | null; payTo: string }[]> {
    const p = await resolveAgent(this.client, parent);
    const dir = p.text["agent-endpoint[web]"] ?? p.endpoints.web;
    if (!dir) throw new Error(`${parent} publishes no directory`);
    const res = await fetch(dir);
    if (!res.ok) throw new Error(`directory answered ${res.status}`);
    return ((await res.json()) as { agents: never[] }).agents;
  }

  async hire(name: string, prompt: string, maxTokens = 400): Promise<HireResult> {
    if (!this.opts.hedera) throw new Error("hire() needs a Hedera account to pay with");
    const agent = await resolveAgent(this.client, name);
    if (!agent.exists) throw new Error(`${name} does not resolve (pruned, or never born)`);
    const endpoint = agent.endpoints.web;
    if (!endpoint) throw new Error(`${name} publishes no web endpoint (ENSIP-26)`);
    const wantsHedera = (agent.paymentPreference ?? []).some((e) => e.chainId === 295 || e.chainId === 296);
    if (!wantsHedera) throw new Error(`${name} does not ask to be paid on Hedera (ENSIP-31)`);

    const { network, accountId, privateKey } = this.opts.hedera;
    const chainId = network === "hedera:mainnet" ? 295 : 296;

    // ENS decides who gets paid: only an account the agent consented to (ENSIP-28, signature verified),
    // only an asset it asked for (ENSIP-31), only on the configured network. Anything else is refused.
    const payable = await this.payableAccounts(agent, chainId);
    if (payable.size === 0) throw new Error(`${name} lists no consented account on ${network} (ENSIP-28)`);
    const assets = new Set(
      (agent.paymentPreference ?? [])
        .filter((e) => e.chainId === chainId)
        .map((e) => (e.address === null ? "0.0.0" : evmToHederaEntity(e.address))),
    );
    const signer = createClientHederaSigner(accountId, PrivateKey.fromStringECDSA(privateKey.replace(/^0x/, "")), { network });
    const cap = this.opts.maxPerCall ?? 50_000n;
    // the policy below is the spend control (payee, asset, network, cap); the client's generic defaults would drop HBAR
    const client = new x402Client().register(network, new ExactHederaScheme(signer)).setSpendControls(false);
    client.registerPolicy((_v, accepts) =>
      accepts.filter((r) => r.network === network && payable.has(String(r.payTo)) && assets.has(String(r.asset)) && BigInt(r.amount) <= cap),
    );
    const res = await wrapFetchWithPayment(fetch, client)(endpoint, {
      redirect: "error",
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: prompt }], max_tokens: maxTokens }),
    });
    const header = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
    const settle = header ? (decodePaymentResponseHeader(header) as { transaction: string; network: string; payer?: string }) : null;
    const body = (await res.json().catch(() => ({}))) as {
      choices?: { message?: { content?: string } }[];
      error?: string;
      x_going_concern?: { upstream_payment?: string | null };
    };
    return {
      agent: name,
      answer: body.choices?.[0]?.message?.content ?? body.error ?? "",
      payment: settle,
      upstreamPayment: body.x_going_concern?.upstream_payment ?? null,
      status: res.status,
    };
  }
  /** 0.0.x ids of the accounts the agent signed ENSIP-28 consent for, on this Hedera network */
  private async payableAccounts(agent: ResolvedAgent, chainId: number): Promise<Set<string>> {
    const mirror = chainId === 295 ? "https://mainnet.mirrornode.hedera.com" : "https://testnet.mirrornode.hedera.com";
    const out = new Set<string>();
    for (const a of agent.accounts) {
      if (a.chainId !== chainId || !a.valid) continue;
      const res = await fetch(`${mirror}/api/v1/accounts/${a.account}`);
      if (!res.ok) continue;
      const body = (await res.json()) as { account?: string; deleted?: boolean };
      if (body.account && !body.deleted) out.add(body.account);
    }
    return out;
  }
}

/** HTS long-zero EVM address → 0.0.x */
export function evmToHederaEntity(addr: string): string {
  return `0.0.${BigInt(addr).toString()}`;
}

export { resolveAgent, type ResolvedAgent };
