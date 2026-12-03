import { microsToTinybar } from "@going-concern/audit";
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment, decodePaymentResponseHeader } from "@x402/fetch";
import { createClientHederaSigner } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { PrivateKey } from "@hiero-ledger/sdk";
import type { Config } from "./config.js";
import { hashscanTx } from "./hedera.js";

/**
 * The judge button: a builder-funded buyer pays a fleet agent over real x402 on
 * Hedera, end to end, through the public endpoint. Its payments are tagged
 * "demo" in the books and never counted as revenue.
 */
export class DemoBuyer {
  private calls: number[] = [];

  constructor(
    private readonly cfg: Config,
    private readonly accountId: string,
    private readonly keyHex: string,
    private readonly demoSecret: string,
    private readonly maxPerHour = 30,
  ) {}

  get account(): string {
    return this.accountId;
  }

  async hire(label: string, question: string): Promise<{
    ok: boolean;
    status: number;
    answer?: string;
    payment?: { tx: string; hashscan: string; payer?: string };
    upstreamPayment?: string | null;
    error?: string;
  }> {
    const now = Date.now();
    this.calls = this.calls.filter((t) => now - t < 3_600_000);
    if (this.calls.length >= this.maxPerHour) return { ok: false, status: 429, error: "demo budget for this hour is spent; try again later" };
    this.calls.push(now);

    const signer = createClientHederaSigner(this.accountId, PrivateKey.fromStringECDSA(this.keyHex.replace(/^0x/, "")), {
      network: this.cfg.net.caip2,
    });
    // our own policy below is the spend control (asset, holdings, cap): the client's generic defaults would drop HBAR
    const client = new x402Client().register(this.cfg.net.caip2, new ExactHederaScheme(signer)).setSpendControls(false);
    // the demo buyer never pays more than about five cents, and only in an asset it actually holds enough of
    const hbarCap = await microsToTinybar(50_000n);
    const bal = await fetch(`${this.cfg.net.mirror}/api/v1/accounts/${this.accountId}`)
      .then((r) => r.json() as Promise<{ balance: { balance: number; tokens: { token_id: string; balance: number }[] } }>)
      .catch(() => null);
    const usdcHeld = BigInt(bal?.balance.tokens.find((t) => t.token_id === this.cfg.net.usdc.tokenId)?.balance ?? 0);
    const hbarHeld = BigInt(bal?.balance.balance ?? 0);
    client.registerPolicy((_v, accepts) =>
      accepts.filter(
        (r) =>
          (r.asset === this.cfg.net.usdc.tokenId && BigInt(r.amount) <= 50_000n && BigInt(r.amount) <= usdcHeld) ||
          (r.asset === "0.0.0" && BigInt(r.amount) <= hbarCap && BigInt(r.amount) + 50_000_000n <= hbarHeld),
      ),
    );
    const paid = wrapFetchWithPayment(fetch, client);
    const res = await paid(`${this.cfg.PUBLIC_URL}/a/${label}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-gc-demo": this.demoSecret },
      body: JSON.stringify({ messages: [{ role: "user", content: question.slice(0, 1000) }], max_tokens: 300 }),
    });
    const header = res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
    const settle = header ? (decodePaymentResponseHeader(header) as { transaction?: string; payer?: string }) : null;
    const body = (await res.json().catch(() => ({}))) as {
      choices?: { message?: { content?: string } }[];
      error?: string;
      x_going_concern?: { upstream_payment?: string | null };
    };
    return {
      ok: res.ok,
      status: res.status,
      answer: body.choices?.[0]?.message?.content,
      payment: settle?.transaction ? { tx: settle.transaction, hashscan: hashscanTx(this.cfg.net, settle.transaction), payer: settle.payer } : undefined,
      upstreamPayment: body.x_going_concern?.upstream_payment ?? null,
      error: body.error,
    };
  }
}
