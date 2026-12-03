import {
  type Address,
  type Hex,
  type LocalAccount,
  type PublicClient,
  concatHex,
  decodeAbiParameters,
  encodeAbiParameters,
  getAddress,
  hashTypedData,
  isAddressEqual,
  numberToHex,
  pad,
  recoverAddress,
  size,
} from "viem";
import { erc1271Abi } from "./abis.js";
import { type Erc7930Entry, decodeErc7930List, encodeErc7930 } from "./erc7930.js";
import { nodeOf } from "./names.js";

/* ------------------------------------------------------------------ */
/* ENSIP-25: agent registry <-> name verification                      */
/* ------------------------------------------------------------------ */

/** `agent-registration[<ERC-7930 registry>][<agentId>]` */
export function ensip25Key(registryChainId: number, registryAddress: Address, agentId: bigint | number | string): string {
  const id = agentId.toString();
  if (id.includes("[") || id.includes("]") || id.length === 0) throw new Error(`invalid agentId ${id}`);
  return `agent-registration[${encodeErc7930({ chainId: registryChainId, address: registryAddress })}][${id}]`;
}

const ENSIP25_KEY_RE = /agent-registration\[(0x[0-9a-fA-F]+)\]\[([^\[\]\s]+)\]/g;

/** Find every ENSIP-25 key quoted inside a text (e.g. an `agent-context` document). */
export function parseEnsip25Keys(text: string): Array<{ key: string; chainId: number; registry: Address; agentId: string }> {
  const out: Array<{ key: string; chainId: number; registry: Address; agentId: string }> = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(ENSIP25_KEY_RE)) {
    const entries = decodeErc7930List(m[1] as Hex);
    if (!entries || entries.length !== 1 || !entries[0]!.address) continue;
    const key = `agent-registration[${(m[1] as string).toLowerCase()}][${m[2]}]`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ key, chainId: entries[0]!.chainId, registry: entries[0]!.address, agentId: m[2]! });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* ENSIP-26: agent-context + agent-endpoint[<protocol>]                */
/* ------------------------------------------------------------------ */

export interface AgentEndpoints {
  web?: string;
  mcp?: string;
  a2a?: string;
  [protocol: string]: string | undefined;
}

const URL_RE = /^(https?:\/\/|ipfs:\/\/)\S+$/;

export function ensip26Records({ context, endpoints }: { context: string; endpoints: AgentEndpoints }): Record<string, string> {
  if (!context) throw new Error("agent-context must be non-empty");
  const out: Record<string, string> = { "agent-context": context };
  for (const [protocol, url] of Object.entries(endpoints)) {
    if (!url) continue;
    if (!/^[a-z0-9-]+$/.test(protocol)) throw new Error(`bad protocol ${protocol}`);
    if (!URL_RE.test(url)) throw new Error(`agent-endpoint[${protocol}] must be an http(s):// or ipfs:// URL`);
    out[`agent-endpoint[${protocol}]`] = url;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* ENSIP-27: node classification                                       */
/* ------------------------------------------------------------------ */

export function ensip27Class(cls = "Agent", schema?: string): Record<string, string> {
  if (!/^[A-Z][A-Za-z]*$/.test(cls)) throw new Error("class must be PascalCase letters");
  const out: Record<string, string> = { class: cls };
  if (schema) {
    if (!/^(ipfs:\/\/|cbor:|https:\/\/)/.test(schema)) throw new Error("schema must start with ipfs://, cbor: or https://");
    out.schema = schema;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* ENSIP-28: name-owned accounts with signed consent                   */
/* ------------------------------------------------------------------ */

export const ENSIP28_CONSENT_TYPEHASH = "0x8dff32c14409d396587044aa7663b77f60b1d374ec13710f3f0acdc3a810a94d";
/** "the proof is valid for at most the two years preceding expiresAt" (2 x 365 days + 1 leap day) */
export const ENSIP28_MAX_WINDOW_SECONDS = 731n * 86400n;

export const ensip28AccountsKey = (chainId: number) => `accounts[${chainId}]`;
export const ensip28ProofKey = (chainId: number, account: Address) => `accounts[${chainId}][${account.toLowerCase()}]`;
export const ENSIP28_CHAINS_KEY = "accounts-chains";

export function ensip28ConsentTypedData(p: {
  name: string;
  /** chain the NAME's records live on (1 for mainnet ENS) */
  ensChainId: number;
  accountChainId: number;
  account: Address;
  expiresAt: bigint;
}) {
  return {
    domain: { name: "ENS Name Owned Accounts", version: "1", chainId: p.ensChainId },
    types: {
      Consent: [
        { name: "node", type: "bytes32" },
        { name: "accountChainId", type: "uint256" },
        { name: "account", type: "address" },
        { name: "expiresAt", type: "uint256" },
      ],
    },
    primaryType: "Consent" as const,
    message: {
      node: nodeOf(p.name),
      accountChainId: BigInt(p.accountChainId),
      account: getAddress(p.account),
      expiresAt: p.expiresAt,
    },
  };
}

export interface Ensip28Proof {
  chainId: number;
  account: Address;
  expiresAt: bigint;
  signature: Hex;
  /** data-record value: abi.encode(uint256 expiresAt, bytes signature) */
  value: Hex;
}

/** Anything that signs EIP-712 locally (viem LocalAccount, e.g. privateKeyToAccount). */
export type TypedDataSigner = Pick<LocalAccount, "address" | "signTypedData">;

/** The listed account signs its consent to being listed under `name`. */
export async function signEnsip28Consent(p: {
  signer: TypedDataSigner;
  name: string;
  ensChainId: number;
  accountChainId: number;
  expiresAt: bigint;
}): Promise<Ensip28Proof> {
  const account = getAddress(p.signer.address);
  const signature = await p.signer.signTypedData(
    ensip28ConsentTypedData({ name: p.name, ensChainId: p.ensChainId, accountChainId: p.accountChainId, account, expiresAt: p.expiresAt }),
  );
  return {
    chainId: p.accountChainId,
    account,
    expiresAt: p.expiresAt,
    signature,
    value: encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [p.expiresAt, signature]),
  };
}

/** Encode `accounts[<chainId>]` = abi.encode(address a1, address a2, …) */
export function ensip28Accounts({ chainId, accounts }: { chainId: number; accounts: Address[] }): { key: string; value: Hex } {
  return { key: ensip28AccountsKey(chainId), value: accounts.length ? concatHex(accounts.map((a) => pad(a.toLowerCase() as Hex, { size: 32 }))) : "0x" };
}

/** Every ENSIP-28 data record for a set of signed proofs (lists, proofs and `accounts-chains`). */
export function ensip28Records(proofs: Ensip28Proof[]): Record<string, Hex> {
  const byChain = new Map<number, Address[]>();
  for (const p of proofs) byChain.set(p.chainId, [...(byChain.get(p.chainId) ?? []), p.account]);
  const out: Record<string, Hex> = {};
  for (const [chainId, accounts] of byChain) {
    const { key, value } = ensip28Accounts({ chainId, accounts });
    out[key] = value;
  }
  for (const p of proofs) out[ensip28ProofKey(p.chainId, p.account)] = p.value;
  out[ENSIP28_CHAINS_KEY] = concatHex([...byChain.keys()].map((c) => numberToHex(c, { size: 32 })));
  return out;
}

export function decodeAddressWords(value: Hex): Address[] | null {
  if (size(value) % 32 !== 0) return null;
  const out: Address[] = [];
  for (let i = 0; i < size(value); i += 32) out.push(getAddress(`0x${value.slice(2 + i * 2 + 24, 2 + (i + 32) * 2)}`));
  return out;
}

export function decodeUintWords(value: Hex): bigint[] | null {
  if (size(value) % 32 !== 0) return null;
  const out: bigint[] = [];
  for (let i = 0; i < size(value); i += 32) out.push(BigInt(`0x${value.slice(2 + i * 2, 2 + (i + 32) * 2)}`));
  return out;
}

export interface Ensip28Verification {
  chainId: number;
  account: Address;
  expiresAt: bigint;
  valid: boolean;
  method: "ecrecover" | "erc1271" | "none";
  /** false when no client for the account's chain was supplied, so code presence was not checked */
  codeChecked: boolean;
  reason?: string;
}

/**
 * ENSIP-28 verification for one listed account. `accountClient` is a client
 * for the chain named by `accountChainId` (Hedera 295, Base 8453, …): it is
 * used to decide between ERC-1271 (account has code) and ecrecover.
 */
export async function verifyEnsip28Consent(p: {
  name: string;
  ensChainId: number;
  accountChainId: number;
  account: Address;
  proof: Hex | null | undefined;
  now?: bigint;
  accountClient?: PublicClient;
}): Promise<Ensip28Verification> {
  const base = { chainId: p.accountChainId, account: getAddress(p.account), expiresAt: 0n, method: "none" as const, codeChecked: false };
  if (!p.proof || p.proof === "0x") return { ...base, valid: false, reason: "no proof record" };
  let expiresAt: bigint;
  let signature: Hex;
  try {
    [expiresAt, signature] = decodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], p.proof);
  } catch {
    return { ...base, valid: false, reason: "proof is not abi.encode(uint256,bytes)" };
  }
  const now = p.now ?? BigInt(Math.floor(Date.now() / 1000));
  const res = { ...base, expiresAt };
  if (expiresAt === 0n) return { ...res, valid: false, reason: "expiresAt is zero" };
  if (signature === "0x") return { ...res, valid: false, reason: "empty signature" };
  if (now >= expiresAt) return { ...res, valid: false, reason: "expired" };
  if (expiresAt - now > ENSIP28_MAX_WINDOW_SECONDS) return { ...res, valid: false, reason: "expiresAt more than two years ahead" };

  const hash = hashTypedData(ensip28ConsentTypedData({ name: p.name, ensChainId: p.ensChainId, accountChainId: p.accountChainId, account: p.account, expiresAt }));

  let hasCode = false;
  let codeChecked = false;
  if (p.accountClient) {
    try {
      const code = await p.accountClient.getCode({ address: p.account });
      hasCode = !!code && code !== "0x";
      codeChecked = true;
    } catch (e) {
      return { ...res, valid: false, reason: `could not read code on chain ${p.accountChainId}: ${(e as Error).message.split("\n")[0]}` };
    }
  }
  if (hasCode) {
    try {
      const magic = await p.accountClient!.readContract({ address: p.account, abi: erc1271Abi, functionName: "isValidSignature", args: [hash, signature] });
      return { ...res, codeChecked, method: "erc1271", valid: magic.toLowerCase() === "0x1626ba7e", reason: magic.toLowerCase() === "0x1626ba7e" ? undefined : "ERC-1271 rejected" };
    } catch {
      return { ...res, codeChecked, method: "erc1271", valid: false, reason: "ERC-1271 call reverted" };
    }
  }
  try {
    const recovered = await recoverAddress({ hash, signature });
    const ok = isAddressEqual(recovered, p.account) && !isAddressEqual(recovered, "0x0000000000000000000000000000000000000000");
    return { ...res, codeChecked, method: "ecrecover", valid: ok, reason: ok ? undefined : "signer is not the account" };
  } catch {
    return { ...res, codeChecked, method: "ecrecover", valid: false, reason: "malformed signature" };
  }
}

/* ------------------------------------------------------------------ */
/* ENSIP-31: payment preferences                                       */
/* ------------------------------------------------------------------ */

export const ENSIP31_KEY = "payment-preference";

export interface PaymentPreference {
  chainId: number;
  /** token contract; omit/null for the chain's native asset */
  asset?: Address | null;
}

export function ensip31PaymentPreference(entries: PaymentPreference[]): Hex {
  return concatHex(entries.map((e) => encodeErc7930({ chainId: e.chainId, address: e.asset ?? null })));
}

/** null when the record is malformed (clients MUST then ignore it entirely). */
export function parseEnsip31PaymentPreference(value: Hex): Erc7930Entry[] | null {
  if (value === "0x") return [];
  return decodeErc7930List(value);
}

/* ------------------------------------------------------------------ */
/* Hedera helpers                                                       */
/* ------------------------------------------------------------------ */

/** `0.0.456858` -> long-zero EVM address `0x000000000000000000000000000000000006f89a` */
export function hederaEntityToEvmAddress(entityId: string): Address {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(entityId);
  if (!m) throw new Error(`not a Hedera entity id: ${entityId}`);
  const [shard, realm, num] = [BigInt(m[1]!), BigInt(m[2]!), BigInt(m[3]!)];
  const hex = numberToHex(shard, { size: 4 }).slice(2) + numberToHex(realm, { size: 8 }).slice(2) + numberToHex(num, { size: 8 }).slice(2);
  return getAddress(`0x${hex}`);
}
