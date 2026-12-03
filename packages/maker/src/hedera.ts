/**
 * Hedera-specific helpers: entity id <-> EVM address, HBAR units, mirror node reads.
 */
import { getAddress, type Address, type Hex } from "viem";
import type { NetworkConfig } from "./networks.js";

export const TINYBAR_PER_HBAR = 100_000_000n;
/** JSON-RPC values are weibar (18 dp); the EVM sees tinybar (8 dp). 1 tinybar = 1e10 weibar. */
export const WEIBAR_PER_TINYBAR = 10_000_000_000n;

export function tinybarToWeibar(t: bigint): bigint {
  return t * WEIBAR_PER_TINYBAR;
}
export function weibarToTinybar(w: bigint): bigint {
  return w / WEIBAR_PER_TINYBAR;
}

/** 0.0.x -> long-zero address. Only valid for tokens and contracts created by HAPI (not CREATE2 pools, not alias accounts). */
export function idToLongZero(id: string): Address {
  const parts = id.split(".");
  if (parts.length !== 3) throw new Error(`bad entity id ${id}`);
  const [shard, realm, num] = parts.map((p) => BigInt(p)) as [bigint, bigint, bigint];
  const hex =
    shard.toString(16).padStart(8, "0") + realm.toString(16).padStart(16, "0") + num.toString(16).padStart(16, "0");
  return getAddress(`0x${hex}`);
}

export function longZeroToId(address: Address): string | null {
  const a = address.toLowerCase();
  // shard 0, realm 0: the first 12 bytes are zero
  if (!/^0x0{24}[0-9a-f]{16}$/.test(a)) return null;
  return `0.0.${BigInt("0x" + a.slice(26))}`;
}

// ---------------------------------------------------------------- mirror node

export class MirrorError extends Error {
  constructor(
    public status: number,
    public url: string,
    body: string,
  ) {
    super(`mirror ${status} ${url}: ${body.slice(0, 200)}`);
  }
}

export async function mirrorGet<T>(net: NetworkConfig, path: string, opts: { retries?: number } = {}): Promise<T> {
  const url = path.startsWith("http") ? path : `${net.mirrorUrl}${path}`;
  const retries = opts.retries ?? 2;
  for (let i = 0; ; i++) {
    const res = await fetch(url, { headers: { accept: "application/json" } });
    if (res.ok) return (await res.json()) as T;
    const body = await res.text();
    if ((res.status === 429 || res.status >= 500) && i < retries) {
      await new Promise((r) => setTimeout(r, 400 * (i + 1)));
      continue;
    }
    throw new MirrorError(res.status, url, body);
  }
}

export interface ExchangeRate {
  centEquivalent: number;
  hbarEquivalent: number;
  expirationTime: number;
  /** USD per HBAR */
  hbarUsd: number;
}

export async function getExchangeRate(net: NetworkConfig): Promise<ExchangeRate> {
  const j = await mirrorGet<{ current_rate: { cent_equivalent: number; hbar_equivalent: number; expiration_time: number } }>(
    net,
    "/api/v1/network/exchangerate",
  );
  const r = j.current_rate;
  return {
    centEquivalent: r.cent_equivalent,
    hbarEquivalent: r.hbar_equivalent,
    expirationTime: r.expiration_time,
    hbarUsd: r.cent_equivalent / r.hbar_equivalent / 100,
  };
}

/** Same conversion the HbarConversion library performs through the 0x168 exchange-rate system contract. */
export function tinycentsToTinybars(tinycents: bigint, rate: ExchangeRate): bigint {
  return (tinycents * BigInt(rate.hbarEquivalent)) / BigInt(rate.centEquivalent);
}

export interface AccountState {
  accountId: string;
  evmAddress: Address;
  /** true if the account's EVM address is its ECDSA alias (required to sign EVM txs via the relay) */
  hasAlias: boolean;
  keyType: string | null;
  hbarTinybar: bigint;
  maxAutoAssociations: number;
  /** tokenId -> balance (smallest unit) for every associated token */
  tokens: Map<string, bigint>;
  /** `${tokenId}->${spenderId}` -> remaining allowance */
  ftAllowances: Map<string, bigint>;
  /** `${tokenId}->${spenderId}` for approved-for-all NFT allowances */
  nftAllowAll: Set<string>;
}

interface MirrorAccount {
  account: string;
  evm_address: string;
  balance: { balance: number };
  max_automatic_token_associations: number;
  key: { _type: string; key: string } | null;
}

export async function readAccountState(net: NetworkConfig, idOrEvm: string): Promise<AccountState | null> {
  let acct: MirrorAccount;
  try {
    acct = await mirrorGet<MirrorAccount>(net, `/api/v1/accounts/${idOrEvm}`);
  } catch (e) {
    if (e instanceof MirrorError && e.status === 404) return null;
    throw e;
  }
  const tokens = new Map<string, bigint>();
  let next: string | null = `/api/v1/accounts/${acct.account}/tokens?limit=100`;
  while (next) {
    const page: { tokens: { token_id: string; balance: number }[]; links: { next: string | null } } = await mirrorGet(net, next);
    for (const t of page.tokens) tokens.set(t.token_id, BigInt(t.balance));
    next = page.links.next;
  }
  const ftAllowances = new Map<string, bigint>();
  const fa = await mirrorGet<{ allowances: { token_id: string; spender: string; amount: number }[] }>(
    net,
    `/api/v1/accounts/${acct.account}/allowances/tokens?limit=100`,
  );
  for (const a of fa.allowances) ftAllowances.set(`${a.token_id}->${a.spender}`, BigInt(a.amount));
  const nftAllowAll = new Set<string>();
  const na = await mirrorGet<{ allowances: { token_id: string; spender: string; approved_for_all: boolean }[] }>(
    net,
    `/api/v1/accounts/${acct.account}/allowances/nfts?limit=100&owner=true`,
  );
  for (const a of na.allowances) if (a.approved_for_all) nftAllowAll.add(`${a.token_id}->${a.spender}`);
  const evm = getAddress(acct.evm_address);
  return {
    accountId: acct.account,
    evmAddress: evm,
    hasAlias: longZeroToId(evm) === null,
    keyType: acct.key?._type ?? null,
    hbarTinybar: BigInt(acct.balance.balance),
    maxAutoAssociations: acct.max_automatic_token_associations,
    tokens,
    ftAllowances,
    nftAllowAll,
  };
}

export interface MirrorContractResult {
  hash: Hex;
  timestamp: string;
  from: string;
  to: string;
  amount: number;
  gas_used: number;
  gas_limit: number;
  gas_price: string;
  call_result: Hex;
  error_message: string | null;
  result: string;
  function_parameters: Hex;
}

/** Look up an EVM tx hash or a Hedera transaction id (0.0.x@s.n or 0.0.x-s-n) on the mirror node. */
export async function getContractResult(net: NetworkConfig, txRef: string): Promise<MirrorContractResult> {
  const ref = txRef.includes("@") ? hederaTxIdToMirror(txRef) : txRef;
  return mirrorGet<MirrorContractResult>(net, `/api/v1/contracts/results/${ref}`, { retries: 6 });
}

export interface ChargedFee {
  transactionId: string;
  chargedTinybar: bigint;
  consensusTimestamp: string;
  result: string;
}

export async function getChargedFee(net: NetworkConfig, consensusTimestamp: string): Promise<ChargedFee> {
  const j = await mirrorGet<{ transactions: { transaction_id: string; charged_tx_fee: number; consensus_timestamp: string; result: string }[] }>(
    net,
    `/api/v1/transactions?timestamp=${consensusTimestamp}`,
    { retries: 6 },
  );
  const t = j.transactions[0];
  if (!t) throw new Error(`no transaction at ${consensusTimestamp}`);
  return {
    transactionId: t.transaction_id,
    chargedTinybar: BigInt(t.charged_tx_fee),
    consensusTimestamp: t.consensus_timestamp,
    result: t.result,
  };
}

/** 0.0.123@1700000000.123456789 -> 0.0.123-1700000000-123456789 */
export function hederaTxIdToMirror(id: string): string {
  const [acct, ts] = id.split("@");
  if (!acct || !ts) return id;
  const [s, n] = ts.split(".");
  return `${acct}-${s}-${n ?? "0"}`;
}

/** 0.0.123-1700000000-123456789 -> 0.0.123@1700000000.123456789 (BookEntry.txRef form) */
export function mirrorTxIdToHedera(id: string): string {
  const m = /^(\d+\.\d+\.\d+)-(\d+)-(\d+)$/.exec(id);
  return m ? `${m[1]}@${m[2]}.${m[3]}` : id;
}
