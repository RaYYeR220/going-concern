/**
 * Minimal read-only client for the Hedera mirror node. No SDK, no keys:
 * anything the verifier concludes, anyone can reproduce with curl.
 */
export class Mirror {
  constructor(private readonly base: string) {}

  async get<T>(path: string): Promise<T> {
    const url = path.startsWith("http") ? path : `${this.base}${path}`;
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(url, { headers: { accept: "application/json" } });
      if (res.ok) return (await res.json()) as T;
      if (res.status === 404) throw new MirrorNotFound(url);
      if (attempt >= 3 || res.status < 500) throw new Error(`mirror ${res.status} ${url}`);
      await sleep(500 * 2 ** attempt);
    }
  }

  /** Resolve the 0.0.x account that owns an EVM alias, or null if none exists yet. */
  async accountForEvm(evm: string): Promise<string | null> {
    try {
      const r = await this.get<{ account: string }>(`/api/v1/accounts/${evm}`);
      return r.account;
    } catch (e) {
      if (e instanceof MirrorNotFound) return null;
      throw e;
    }
  }

  async transaction(txId: string): Promise<MirrorTx | null> {
    const id = toMirrorTxId(txId);
    try {
      const r = await this.get<{ transactions: MirrorTx[] }>(`/api/v1/transactions/${id}`);
      return r.transactions[0] ?? null;
    } catch (e) {
      if (e instanceof MirrorNotFound) return null;
      throw e;
    }
  }

  /** Wait until the mirror node has indexed a transaction (it lags consensus by a few seconds). */
  async waitForTransaction(txId: string, timeoutMs = 30_000): Promise<MirrorTx> {
    const t0 = Date.now();
    for (;;) {
      const tx = await this.transaction(txId);
      if (tx) return tx;
      if (Date.now() - t0 > timeoutMs) throw new Error(`mirror never indexed ${txId}`);
      await sleep(1500);
    }
  }

  async balances(accountId: string): Promise<{ hbarTinybar: bigint; tokens: Map<string, bigint> }> {
    const r = await this.get<{ balance: { balance: number; tokens: { token_id: string; balance: number }[] } }>(
      `/api/v1/accounts/${accountId}`,
    );
    const tokens = new Map<string, bigint>();
    for (const t of r.balance.tokens) tokens.set(t.token_id, BigInt(t.balance));
    return { hbarTinybar: BigInt(r.balance.balance), tokens };
  }

  async topicMessages(topicId: string, afterSeq = 0): Promise<{ seq: number; at: string; payer: string; message: string }[]> {
    const out: { seq: number; at: string; payer: string; message: string }[] = [];
    let next: string | null = `/api/v1/topics/${topicId}/messages?limit=100&order=asc&sequencenumber=gt:${afterSeq}`;
    while (next) {
      const r: { messages: MirrorTopicMessage[]; links: { next: string | null } } = await this.get(next);
      for (const m of r.messages) {
        out.push({
          seq: m.sequence_number,
          at: m.consensus_timestamp,
          payer: m.payer_account_id,
          message: Buffer.from(m.message, "base64").toString("utf8"),
        });
      }
      next = r.links.next;
    }
    return out;
  }
}

export class MirrorNotFound extends Error {}

export interface MirrorTransfer {
  account: string;
  amount: number;
  is_approval?: boolean;
}
export interface MirrorTokenTransfer extends MirrorTransfer {
  token_id: string;
}
export interface MirrorTx {
  transaction_id: string;
  consensus_timestamp: string;
  result: string;
  name: string;
  charged_tx_fee: number;
  transfers: MirrorTransfer[];
  token_transfers: MirrorTokenTransfer[];
  memo_base64?: string;
}
interface MirrorTopicMessage {
  sequence_number: number;
  consensus_timestamp: string;
  payer_account_id: string;
  message: string;
}

/** 0.0.123@1700000000.123456789 → 0.0.123-1700000000-123456789 (mirror format) */
export function toMirrorTxId(txId: string): string {
  if (!txId.includes("@")) return txId;
  const [acct, ts] = txId.split("@") as [string, string];
  const [s, ns] = ts.split(".") as [string, string];
  return `${acct}-${s}-${ns}`;
}

export function hashscanTx(hashscanBase: string, txId: string): string {
  return `${hashscanBase}/transaction/${toMirrorTxId(txId)}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
