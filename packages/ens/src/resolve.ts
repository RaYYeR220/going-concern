import {
  type Address,
  type Hex,
  type PublicClient,
  decodeAbiParameters,
  decodeFunctionResult,
  encodeFunctionData,
  zeroAddress,
} from "viem";
import { resolverProfileAbi, universalResolverAbi } from "./abis.js";
import { ensV2Addresses } from "./addresses.js";
import {
  ENSIP28_CHAINS_KEY,
  ENSIP31_KEY,
  type Ensip28Verification,
  decodeAddressWords,
  decodeUintWords,
  ensip25Key,
  ensip28AccountsKey,
  ensip28ProofKey,
  parseEnsip25Keys,
  parseEnsip31PaymentPreference,
  verifyEnsip28Consent,
} from "./ensip.js";
import type { Erc7930Entry } from "./erc7930.js";
import { dnsEncode, nodeOf, normalize } from "./names.js";
import { type Registration8004Check, check8004RegistrySide } from "./erc8004.js";

export const FLEET_TEXT_KEYS = ["x-genome", "x-parent", "x-generation", "x-books", "x-price", "x-status", "x-species", "x-lineage"] as const;
export const DEFAULT_ENDPOINT_PROTOCOLS = ["web", "mcp", "a2a"] as const;

type Query = { kind: "text" | "data"; key: string };

/**
 * One Universal Resolver call for many records: `UR.resolve(name, multicall([...]))`.
 * Returns per-key values ("" / "0x" when absent or reverted) and the resolver the UR used.
 */
export async function resolveRecords(
  client: PublicClient,
  name: string,
  queries: Query[],
  universalResolver?: Address,
): Promise<{ resolver: Address; text: Record<string, string>; data: Record<string, Hex> }> {
  const ur = universalResolver ?? ensV2Addresses(client.chain!.id as 1).universalResolver;
  const node = nodeOf(name);
  const calls = queries.map((q) => encodeFunctionData({ abi: resolverProfileAbi, functionName: q.kind, args: [node, q.key] }));
  const outer = encodeFunctionData({ abi: resolverProfileAbi, functionName: "multicall", args: [calls] });
  const [raw, resolver] = await client.readContract({ address: ur, abi: universalResolverAbi, functionName: "resolve", args: [dnsEncode(name), outer] });
  const [results] = decodeAbiParameters([{ type: "bytes[]" }], raw);
  const text: Record<string, string> = {};
  const data: Record<string, Hex> = {};
  queries.forEach((q, i) => {
    const r = results[i] ?? "0x";
    try {
      if (q.kind === "text") text[q.key] = decodeFunctionResult({ abi: resolverProfileAbi, functionName: "text", data: r }) as string;
      else data[q.key] = decodeFunctionResult({ abi: resolverProfileAbi, functionName: "data", data: r }) as Hex;
    } catch {
      if (q.kind === "text") text[q.key] = "";
      else data[q.key] = "0x";
    }
  });
  return { resolver, text, data };
}

export interface ResolvedAgent {
  name: string;
  node: Hex;
  /** true only when the name has its own resolver AND an `agent-context` (ENSIP-26) */
  exists: boolean;
  /** resolver the UR used (an ancestor's resolver when the name itself has none) */
  resolver: Address | null;
  /** false = the UR fell back to an ancestor's resolver (wildcard) */
  ownResolver: boolean;
  class?: string;
  schema?: string;
  context?: string;
  endpoints: Record<string, string>;
  fleet: {
    genome?: unknown;
    genomeRaw?: string;
    parent?: string;
    generation?: number;
    books?: string;
    price?: string;
    status?: string;
    species?: string;
    lineage?: string;
  };
  /** ENSIP-25 links: verified = the ENS side holds a non-empty value; registrySide = ERC-8004 entry names this ENS name */
  registrations: Array<{ key: string; chainId: number; registry: Address; agentId: string; value: string; verified: boolean; registrySide?: Registration8004Check }>;
  /** ENSIP-28 accounts, every consent signature checked */
  accounts: Ensip28Verification[];
  /** ENSIP-31, null if the record is malformed */
  paymentPreference: Erc7930Entry[] | null;
  text: Record<string, string>;
  data: Record<string, Hex>;
}

export interface ResolveAgentOptions {
  universalResolver?: Address;
  /** chain the ENS records live on (ENSIP-28 consent domain); default: client chain */
  ensChainId?: number;
  /** clients for the chains accounts live on (295 Hedera, 8453 Base, …) to pick ERC-1271 vs ecrecover */
  accountClients?: Record<number, PublicClient>;
  endpointProtocols?: string[];
  extraTextKeys?: string[];
  extraDataKeys?: string[];
  /** ENSIP-25 hints in addition to the keys quoted in agent-context */
  registrations?: Array<{ chainId: number; registry: Address; agentId: bigint | number | string }>;
  /** also check the ERC-8004 side when the registry is on the client's chain (default true) */
  checkRegistrySide?: boolean;
  now?: bigint;
}

/**
 * Resolve an agent name through the Universal Resolver only (no hard-coded
 * resolvers) and verify what can be verified: ENSIP-25 links (both sides when
 * the registry is reachable) and every ENSIP-28 consent signature.
 */
export async function resolveAgent(client: PublicClient, rawName: string, opts: ResolveAgentOptions = {}): Promise<ResolvedAgent> {
  const name = normalize(rawName);
  const node = nodeOf(name);
  const ur = opts.universalResolver ?? ensV2Addresses(client.chain!.id as 1).universalResolver;
  const ensChainId = opts.ensChainId ?? client.chain!.id;
  const empty: ResolvedAgent = {
    name,
    node,
    exists: false,
    resolver: null,
    ownResolver: false,
    endpoints: {},
    fleet: {},
    registrations: [],
    accounts: [],
    paymentPreference: null,
    text: {},
    data: {},
  };

  let resolverFound: Address;
  let offset: bigint;
  try {
    [resolverFound, , offset] = await client.readContract({ address: ur, abi: universalResolverAbi, functionName: "findResolver", args: [dnsEncode(name)] });
  } catch {
    return empty;
  }
  if (resolverFound === zeroAddress) return empty;

  const protocols = opts.endpointProtocols ?? [...DEFAULT_ENDPOINT_PROTOCOLS];
  const textKeys = ["class", "schema", "agent-context", ...protocols.map((p) => `agent-endpoint[${p}]`), ...FLEET_TEXT_KEYS, ...(opts.extraTextKeys ?? [])];
  const dataKeys = [ENSIP28_CHAINS_KEY, ENSIP31_KEY, ...(opts.extraDataKeys ?? [])];

  let r1: Awaited<ReturnType<typeof resolveRecords>>;
  try {
    r1 = await resolveRecords(client, name, [...textKeys.map((key) => ({ kind: "text" as const, key })), ...dataKeys.map((key) => ({ kind: "data" as const, key }))], ur);
  } catch {
    return { ...empty, resolver: resolverFound, ownResolver: offset === 0n };
  }
  const text = { ...r1.text };
  const data = { ...r1.data };

  // round 2: ENSIP-25 keys + ENSIP-28 account lists
  const regs = new Map<string, { key: string; chainId: number; registry: Address; agentId: string }>();
  for (const r of parseEnsip25Keys(text["agent-context"] ?? "")) regs.set(r.key, r);
  for (const h of opts.registrations ?? []) {
    const key = ensip25Key(h.chainId, h.registry, h.agentId);
    regs.set(key, { key, chainId: h.chainId, registry: h.registry, agentId: h.agentId.toString() });
  }
  const chains = (decodeUintWords(data[ENSIP28_CHAINS_KEY] ?? "0x") ?? []).map(Number);
  const r2 = await resolveRecords(
    client,
    name,
    [...[...regs.keys()].map((key) => ({ kind: "text" as const, key })), ...chains.map((c) => ({ kind: "data" as const, key: ensip28AccountsKey(c) }))],
    ur,
  );
  Object.assign(text, r2.text);
  Object.assign(data, r2.data);

  // round 3: ENSIP-28 proofs
  const listed: Array<{ chainId: number; account: Address }> = [];
  for (const c of chains) for (const a of decodeAddressWords(data[ensip28AccountsKey(c)] ?? "0x") ?? []) listed.push({ chainId: c, account: a });
  const r3 = listed.length ? await resolveRecords(client, name, listed.map((l) => ({ kind: "data" as const, key: ensip28ProofKey(l.chainId, l.account) })), ur) : { data: {} as Record<string, Hex> };
  Object.assign(data, r3.data);

  const accounts = await Promise.all(
    listed.map((l) =>
      verifyEnsip28Consent({
        name,
        ensChainId,
        accountChainId: l.chainId,
        account: l.account,
        proof: data[ensip28ProofKey(l.chainId, l.account)],
        now: opts.now,
        accountClient: opts.accountClients?.[l.chainId],
      }),
    ),
  );

  const registrations: ResolvedAgent["registrations"] = [];
  for (const r of regs.values()) {
    const value = text[r.key] ?? "";
    const entry: ResolvedAgent["registrations"][number] = { ...r, value, verified: value.length > 0 };
    if ((opts.checkRegistrySide ?? true) && r.chainId === client.chain!.id) {
      entry.registrySide = await check8004RegistrySide(client, { registry: r.registry, agentId: BigInt(r.agentId), ensName: name });
    }
    registrations.push(entry);
  }

  const endpoints: Record<string, string> = {};
  for (const p of protocols) if (text[`agent-endpoint[${p}]`]) endpoints[p] = text[`agent-endpoint[${p}]`]!;
  const nz = (k: string) => (text[k] ? text[k] : undefined);
  let genome: unknown;
  if (text["x-genome"]) {
    try {
      genome = JSON.parse(text["x-genome"]);
    } catch {
      genome = undefined;
    }
  }
  const ownResolver = offset === 0n;
  return {
    name,
    node,
    exists: ownResolver && !!text["agent-context"],
    resolver: r1.resolver,
    ownResolver,
    class: nz("class"),
    schema: nz("schema"),
    context: nz("agent-context"),
    endpoints,
    fleet: {
      genome,
      genomeRaw: nz("x-genome"),
      parent: nz("x-parent"),
      generation: text["x-generation"] ? Number(text["x-generation"]) : undefined,
      books: nz("x-books"),
      price: nz("x-price"),
      status: nz("x-status"),
      species: nz("x-species"),
      lineage: nz("x-lineage"),
    },
    registrations,
    accounts,
    paymentPreference: parseEnsip31PaymentPreference(data[ENSIP31_KEY] ?? "0x"),
    text,
    data,
  };
}
