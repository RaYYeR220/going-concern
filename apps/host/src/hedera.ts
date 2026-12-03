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
  type Transaction,
  type TransactionResponse,
} from "@hiero-ledger/sdk";
import type { HederaNet, NetConstants } from "./config.js";
import { toMirrorTxId } from "@going-concern/audit";
export { Mirror, MirrorNotFound, toMirrorTxId, sleep, type MirrorTx, type MirrorTransfer, type MirrorTokenTransfer } from "@going-concern/audit";

export function hashscanTx(net: NetConstants, txId: string): string {
  return `${net.hashscan}/transaction/${toMirrorTxId(txId)}`;
}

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
  // no automatic associations: nobody can airdrop a token into an agent and block its account deletion
  const tx = new AccountCreateTransaction()
    .setECDSAKeyWithAlias(key)
    .setInitialBalance(Hbar.from(initialTinybar.toString(), HbarUnit.Tinybar))
    .setMaxAutomaticTokenAssociations(0)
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

/**
 * Run a transaction that the agent's key authorises but someone else pays for
 * (the breeder pays the fees of a wind-down, so a broke agent can still be closed).
 */
export async function paidBy(payer: Client, tx: Transaction, agentKey: PrivateKey): Promise<string> {
  const signed = await tx.freezeWith(payer).sign(agentKey);
  const resp = await signed.execute(payer);
  await resp.getReceipt(payer);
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


/**
 * An account created by sending HBAR to an EVM address is "hollow" until it
 * pays for a transaction with its own key. Complete it with a 1-tinybar transfer.
 */
export async function ensureCompleted(net: HederaNet, mirror: { get<T>(p: string): Promise<T> }, account: KeyedAccount, to: string): Promise<boolean> {
  const info = await mirror.get<{ key: unknown }>(`/api/v1/accounts/${account.accountId}`);
  if (info.key) return false;
  const c = clientFor(net, account);
  try {
    await transferHbar(c, account, to, 1n, "complete account");
    return true;
  } finally {
    c.close();
  }
}
