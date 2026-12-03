import {
  AccountCreateTransaction,
  AccountId,
  AccountInfoQuery,
  Client,
  Hbar,
  HbarUnit,
  PrivateKey,
  TokenAssociateTransaction,
  TokenId,
  TopicCreateTransaction,
  TopicId,
  TopicMessageSubmitTransaction,
  TransferTransaction,
  type TransactionResponse,
} from "@hiero-ledger/sdk";
import type { HederaNet, NetConstants } from "./config.js";

/** A Hedera identity controlled by one secp256k1 key. Its EVM address is the same on Base and Ethereum. */
export interface KeyedAccount {
  accountId: string;
  key: PrivateKey;
  evmAddress: `0x${string}`;
}

export function keyFromHex(hex: string): PrivateKey {
  return PrivateKey.fromStringECDSA(hex.replace(/^0x/, ""));
}

export function evmAddressOf(key: PrivateKey): `0x${string}` {
  return `0x${key.publicKey.toEvmAddress()}` as `0x${string}`;
}

export function clientFor(net: HederaNet, operator: KeyedAccount): Client {
  const c = net === "mainnet" ? Client.forMainnet() : Client.forTestnet();
  c.setOperator(AccountId.fromString(operator.accountId), operator.key);
  c.setDefaultMaxTransactionFee(new Hbar(5));
  return c;
}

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

export function hashscanTx(net: NetConstants, txId: string): string {
  return `${net.hashscan}/transaction/${toMirrorTxId(txId)}`;
}

/**
 * Create a new agent account: an ECDSA key with its EVM alias, funded by the parent.
 * Unlimited automatic token associations so the agent can receive USDC and LP NFTs
 * without a separate association transaction.
 */
export async function createAgentAccount(
  parentClient: Client,
  key: PrivateKey,
  initialTinybar: bigint,
  memo: string,
): Promise<{ accountId: string; txId: string }> {
  const tx = new AccountCreateTransaction()
    .setECDSAKeyWithAlias(key)
    .setInitialBalance(Hbar.from(initialTinybar.toString(), HbarUnit.Tinybar))
    .setMaxAutomaticTokenAssociations(-1)
    .setAccountMemo(memo.slice(0, 100));
  const resp = await tx.execute(parentClient);
  const receipt = await resp.getReceipt(parentClient);
  if (!receipt.accountId) throw new Error("account create returned no account id");
  return { accountId: receipt.accountId.toString(), txId: resp.transactionId.toString() };
}

export async function associateTokens(client: Client, account: KeyedAccount, tokenIds: string[]): Promise<string> {
  const tx = await new TokenAssociateTransaction()
    .setAccountId(AccountId.fromString(account.accountId))
    .setTokenIds(tokenIds.map((t) => TokenId.fromString(t)))
    .freezeWith(client)
    .sign(account.key);
  const resp = await tx.execute(client);
  await resp.getReceipt(client);
  return resp.transactionId.toString();
}

/** A topic whose submit key is the agent's own key: only the agent can write its books. */
export async function createBooksTopic(client: Client, submitKey: PrivateKey, memo: string): Promise<{ topicId: string; txId: string }> {
  const tx = await new TopicCreateTransaction()
    .setSubmitKey(submitKey.publicKey)
    .setTopicMemo(memo.slice(0, 100))
    .freezeWith(client)
    .sign(submitKey);
  const resp = await tx.execute(client);
  const receipt = await resp.getReceipt(client);
  if (!receipt.topicId) throw new Error("topic create returned no topic id");
  return { topicId: receipt.topicId.toString(), txId: resp.transactionId.toString() };
}

export async function submitToTopic(
  client: Client,
  topicId: string,
  submitKey: PrivateKey,
  message: string,
): Promise<{ txId: string; seq: number }> {
  const tx = await new TopicMessageSubmitTransaction()
    .setTopicId(TopicId.fromString(topicId))
    .setMessage(message)
    .freezeWith(client)
    .sign(submitKey);
  const resp = await tx.execute(client);
  const receipt = await resp.getReceipt(client);
  return { txId: resp.transactionId.toString(), seq: Number(receipt.topicSequenceNumber ?? 0) };
}

export async function transferHbar(client: Client, from: KeyedAccount, to: string, tinybar: bigint, memo?: string): Promise<string> {
  const amt = Hbar.from(tinybar.toString(), HbarUnit.Tinybar);
  let tx = new TransferTransaction()
    .addHbarTransfer(AccountId.fromString(from.accountId), amt.negated())
    .addHbarTransfer(AccountId.fromString(to), amt);
  if (memo) tx = tx.setTransactionMemo(memo.slice(0, 100));
  const signed = await tx.freezeWith(client).sign(from.key);
  return finish(client, await signed.execute(client));
}

export async function transferToken(
  client: Client,
  from: KeyedAccount,
  to: string,
  tokenId: string,
  amount: bigint,
  memo?: string,
): Promise<string> {
  let tx = new TransferTransaction()
    .addTokenTransfer(TokenId.fromString(tokenId), AccountId.fromString(from.accountId), -Number(amount))
    .addTokenTransfer(TokenId.fromString(tokenId), AccountId.fromString(to), Number(amount));
  if (memo) tx = tx.setTransactionMemo(memo.slice(0, 100));
  const signed = await tx.freezeWith(client).sign(from.key);
  return finish(client, await signed.execute(client));
}

async function finish(client: Client, resp: TransactionResponse): Promise<string> {
  await resp.getReceipt(client);
  return resp.transactionId.toString();
}

export async function accountExists(client: Client, accountId: string): Promise<boolean> {
  try {
    await new AccountInfoQuery().setAccountId(AccountId.fromString(accountId)).execute(client);
    return true;
  } catch {
    return false;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
