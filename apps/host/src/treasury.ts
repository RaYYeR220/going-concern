import { AbstractPolicy, AgentMode, HederaAgentAPI, type Context, type PreToolExecutionParams } from "@hashgraph/hedera-agent-kit";
import { HcsAuditTrailHook } from "@hashgraph/hedera-agent-kit/hooks";
import {
  coreAccountPlugin,
  coreTokenPlugin,
  TRANSFER_FUNGIBLE_TOKEN_TOOL,
  TRANSFER_HBAR_TOOL,
} from "@hashgraph/hedera-agent-kit/plugins";
import type { Client } from "@hiero-ledger/sdk";

/**
 * Treasury guard for an agent's own money moves on Hedera.
 *
 * Every outgoing HBAR or token transfer an agent makes goes through a Hedera
 * Agent Kit tool, and this policy runs before the transaction is built:
 *  - the recipient must be on the allowlist (its parent, its children, its heir),
 *  - the rolling 24h total per asset must stay under the cap,
 *  - anything it cannot read is refused (fails closed).
 * The kit's own HCS audit hook then records each executed transfer on the
 * agent's books topic.
 */
export class TreasuryPolicy extends AbstractPolicy {
  readonly name = "Treasury Policy";
  readonly description = "Allowlisted recipients and a rolling 24h cap per asset; refuses what it cannot read";
  readonly relevantTools = [TRANSFER_HBAR_TOOL, TRANSFER_FUNGIBLE_TOKEN_TOOL];
  readonly refusals: { at: string; tool: string; reason: string }[] = [];
  lastReservation: number | null = null;

  constructor(
    private readonly caps: Record<string, number>, // asset ("HBAR" or token id) → max per 24h, display units
    private readonly allowedRecipients: () => Set<string>,
    /** spend history survives restarts: it lives in the host's store, not in this object */
    private readonly spends: SpendLog = memorySpendLog(),
  ) {
    super();
  }

  protected override shouldBlockPreToolExecution(params: PreToolExecutionParams, method: string): boolean {
    const raw = params.rawParams as { transfers?: { accountId?: unknown; amount?: unknown }[]; tokenId?: unknown } | undefined;
    const refuse = (reason: string) => {
      this.refusals.push({ at: new Date().toISOString(), tool: method, reason });
      return true;
    };
    if (!raw || !Array.isArray(raw.transfers) || raw.transfers.length === 0) return refuse("unreadable transfer list");
    const asset = method === TRANSFER_HBAR_TOOL ? "HBAR" : typeof raw.tokenId === "string" ? raw.tokenId : null;
    if (!asset) return refuse("unknown asset");
    const cap = this.caps[asset];
    if (cap === undefined) return refuse(`no cap configured for ${asset}`);
    const allowed = this.allowedRecipients();
    let total = 0;
    for (const t of raw.transfers) {
      const to = typeof t.accountId === "string" ? t.accountId : null;
      const amt = typeof t.amount === "number" ? t.amount : Number.NaN;
      if (!to || !Number.isFinite(amt) || amt < 0) return refuse("unreadable transfer");
      if (!allowed.has(to)) return refuse(`recipient ${to} is not on the allowlist`);
      total += amt;
    }
    // an estate (the whole remaining balance, to the heir, when the breeder winds an agent down) is not
    // a discretionary spend: it is exempt from the daily cap, but never from the allowlist above
    const memo = (params.rawParams as { transactionMemo?: unknown }).transactionMemo;
    if (typeof memo === "string" && memo.startsWith(ESTATE_MEMO)) return false;
    const used = this.spends.usedSince(asset, Date.now() - 86_400_000);
    if (used + total > cap) return refuse(`${asset} 24h cap ${cap} would be exceeded (${used} used, ${total} asked)`);
    // reserved now, released by the treasury if the transfer then fails
    this.lastReservation = this.spends.add(asset, total, Date.now());
    return false;
  }
}

export class PolicyRefusal extends Error {}

export const ESTATE_MEMO = "estate of ";

export interface SpendLog {
  usedSince(asset: string, since: number): number;
  /** returns a reservation id */
  add(asset: string, amount: number, at: number): number;
  remove(id: number): void;
}

export function memorySpendLog(): SpendLog {
  const xs: { id: number; asset: string; amount: number; at: number }[] = [];
  let n = 0;
  return {
    usedSince: (asset, since) => xs.filter((x) => x.asset === asset && x.at > since).reduce((a, x) => a + x.amount, 0),
    add: (asset, amount, at) => {
      xs.push({ id: ++n, asset, amount, at });
      return n;
    },
    remove: (id) => {
      const i = xs.findIndex((x) => x.id === id);
      if (i >= 0) xs.splice(i, 1);
    },
  };
}

export interface Treasury {
  api: HederaAgentAPI;
  policy: TreasuryPolicy;
  sendHbar(to: string, hbar: number, memo: string): Promise<string>;
  sendToken(tokenId: string, to: string, amountDisplay: number, memo: string): Promise<string>;
}

export function makeTreasury(opts: {
  client: Client;
  accountId: string;
  booksTopic: string;
  caps: Record<string, number>;
  allowedRecipients: () => Set<string>;
  spends?: SpendLog;
}): Treasury {
  const spends = opts.spends ?? memorySpendLog();
  const policy = new TreasuryPolicy(opts.caps, opts.allowedRecipients, spends);
  const context: Context = {
    accountId: opts.accountId,
    mode: AgentMode.AUTONOMOUS,
    hooks: [policy, new HcsAuditTrailHook([TRANSFER_HBAR_TOOL, TRANSFER_FUNGIBLE_TOKEN_TOOL], opts.booksTopic)],
  };
  const tools = [...coreAccountPlugin.tools(context), ...coreTokenPlugin.tools(context)].filter(
    (t) => t.method === TRANSFER_HBAR_TOOL || t.method === TRANSFER_FUNGIBLE_TOKEN_TOOL,
  );
  const api = new HederaAgentAPI(opts.client, context, tools);

  const release = () => {
    if (policy.lastReservation !== null) spends.remove(policy.lastReservation);
    policy.lastReservation = null;
  };
  const run = async (method: string, args: Record<string, unknown>): Promise<string> => {
    const before = policy.refusals.length;
    policy.lastReservation = null;
    let out: string;
    try {
      out = await api.run(method, args);
    } catch (e) {
      if (policy.refusals.length > before) throw new PolicyRefusal(policy.refusals.at(-1)!.reason);
      // only a failure the network rejected before consensus frees the allowance; anything else may have
      // executed, so it stays counted (fail closed)
      if (/precheck|INSUFFICIENT_PAYER_BALANCE|INVALID_SIGNATURE|TOKEN_NOT_ASSOCIATED/i.test(String((e as Error).message))) release();
      throw e;
    }
    if (policy.refusals.length > before) throw new PolicyRefusal(policy.refusals.at(-1)!.reason);
    const id = /(\d+\.\d+\.\d+@\d+\.\d+)/.exec(out)?.[1];
    if (!id) {
      release();
      throw new Error(`treasury transfer did not return a transaction id: ${out.slice(0, 200)}`);
    }
    return id;
  };

  return {
    api,
    policy,
    sendHbar: (to, hbar, memo) => run(TRANSFER_HBAR_TOOL, { transfers: [{ accountId: to, amount: hbar }], transactionMemo: memo }),
    sendToken: (tokenId, to, amountDisplay, memo) =>
      run(TRANSFER_FUNGIBLE_TOKEN_TOOL, { tokenId, transfers: [{ accountId: to, amount: amountDisplay }], transactionMemo: memo }),
  };
}
