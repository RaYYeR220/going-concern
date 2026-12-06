import {
  type Abi,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type Transport,
  type WalletClient,
  bytesToHex,
  encodeFunctionData,
  erc20Abi,
  isAddressEqual,
  keccak256,
  parseEventLogs,
  stringToHex,
  zeroAddress,
  zeroHash,
} from "viem";
import { ethRegistrarAbi, permissionedResolverAbi, registryAbi, verifiableFactoryAbi } from "./abis.js";
import { type EnsChainId, type EnsV2Addresses, ensV2Addresses } from "./addresses.js";
import { childName, dnsEncode, labelId, nodeOf } from "./names.js";
import { EAC_ALL_ROLES, type RecordKind, RegistryRoles, ResolverRoles, admin, roleForKind } from "./roles.js";

export type Wallet = WalletClient<Transport, Chain, Account>;

export interface TxRecord {
  op: string;
  hash: Hex;
  gasUsed: bigint;
  from: Address;
}

export interface FleetContext {
  publicClient: PublicClient;
  /** owner of the parent name: pays for everything and keeps every admin role */
  breeder: Wallet;
  addresses: EnsV2Addresses;
  /** chain the names' records live on (ENSIP-28 consent domain) */
  ensChainId: EnsChainId;
  /** parent `.eth` label, e.g. "going-concern" -> going-concern.eth */
  parentLabel: string;
  /** fleet UserRegistry; filled by ensureFleetRegistry / deployFleetRegistry */
  fleetRegistry?: Address;
  /** called after every mined transaction (gas accounting) */
  onTx?: (tx: TxRecord) => void;
}

export function createFleetContext(p: {
  publicClient: PublicClient;
  breeder: Wallet;
  parentLabel: string;
  addresses?: EnsV2Addresses;
  fleetRegistry?: Address;
  onTx?: (tx: TxRecord) => void;
}): FleetContext {
  const chainId = p.publicClient.chain?.id;
  if (chainId !== 1 && chainId !== 11155111) throw new Error(`ENSv2 is on chain 1 or 11155111, client is on ${chainId}`);
  return {
    publicClient: p.publicClient,
    breeder: p.breeder,
    addresses: p.addresses ?? ensV2Addresses(chainId),
    ensChainId: chainId,
    parentLabel: p.parentLabel,
    fleetRegistry: p.fleetRegistry,
    onTx: p.onTx,
  };
}

export const parentName = (ctx: FleetContext) => `${ctx.parentLabel}.eth`;
export const agentName = (ctx: FleetContext, label: string) => childName(label, parentName(ctx));

/* ------------------------------------------------------------------ */
/* tx plumbing                                                          */
/* ------------------------------------------------------------------ */

interface Call {
  address: Address;
  abi: Abi;
  functionName: string;
  args: readonly unknown[];
}

/** Simulate (so reverts surface as decoded EAC/registry errors), send, wait, record gas. */
export async function sendTx(
  ctx: Pick<FleetContext, "publicClient" | "onTx">,
  wallet: Wallet,
  op: string,
  call: Call,
): Promise<{ result: unknown; receipt: TransactionReceipt; tx: TxRecord }> {
  // a load-balanced public RPC can answer from a node a block or two behind the one that mined our last
  // transaction, so a call into a contract deployed a moment ago may see no code yet: retry those reads
  let sim: { request: unknown; result: unknown } | undefined;
  for (let attempt = 0; ; attempt++) {
    try {
      sim = await ctx.publicClient.simulateContract({ ...call, account: wallet.account } as never);
      break;
    } catch (e) {
      if (attempt >= 5 || !/returned no data/.test(String((e as Error).message))) throw e;
      await new Promise((r) => setTimeout(r, 2000 * (attempt + 1)));
    }
  }
  const { request, result } = sim;
  const hash = await wallet.writeContract(request as never);
  const receipt = await ctx.publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${op}: transaction ${hash} reverted`);
  const tx: TxRecord = { op, hash, gasUsed: receipt.gasUsed, from: wallet.account.address };
  ctx.onTx?.(tx);
  return { result, receipt, tx };
}

const randomSalt = (): bigint => BigInt(bytesToHex(crypto.getRandomValues(new Uint8Array(32))));

/** EAC resource for a key-scoped resolver role: keccak256(bytes(key)). */
export const keyResource = (key: string): bigint => BigInt(keccak256(stringToHex(key)));

/** Setter calldata `grantSetterRoles` decodes; only selector + key matter. */
export function setterFor(kind: RecordKind, key: string): Hex {
  return kind === "text"
    ? encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: ["0x00", key, ""] })
    : encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setData", args: ["0x00", key, "0x"] });
}

function recordCalls(name: string, text: Record<string, string> = {}, data: Record<string, Hex> = {}): Hex[] {
  const dns = dnsEncode(name);
  return [
    ...Object.entries(text).map(([k, v]) => encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setText", args: [dns, k, v] })),
    ...Object.entries(data).map(([k, v]) => encodeFunctionData({ abi: permissionedResolverAbi, functionName: "setData", args: [dns, k, v] })),
  ];
}

/* ------------------------------------------------------------------ */
/* PermissionedResolver deploy (one per name)                           */
/* ------------------------------------------------------------------ */

export async function deployResolver(
  ctx: FleetContext,
  p: {
    name: string;
    text?: Record<string, string>;
    data?: Record<string, Hex>;
    /** extra ROOT grants written at init (the breeder always gets every role) */
    rootGrants?: Array<{ account: Address; roleBitmap: bigint }>;
    salt?: bigint;
    op?: string;
  },
): Promise<{ resolver: Address; tx: TxRecord }> {
  const init = encodeFunctionData({
    abi: permissionedResolverAbi,
    functionName: "initialize",
    args: [[{ account: ctx.breeder.account.address, roleBitmap: EAC_ALL_ROLES }, ...(p.rootGrants ?? [])], recordCalls(p.name, p.text, p.data)],
  });
  const { receipt, tx } = await sendTx(ctx, ctx.breeder, p.op ?? "resolver.deploy", {
    address: ctx.addresses.verifiableFactory,
    abi: verifiableFactoryAbi,
    functionName: "deployProxy",
    args: [ctx.addresses.permissionedResolverImpl, p.salt ?? randomSalt(), init],
  });
  const ev = parseEventLogs({ abi: verifiableFactoryAbi, eventName: "ProxyDeployed", logs: receipt.logs }).find((l) =>
    isAddressEqual(l.args.sender, ctx.breeder.account.address),
  );
  if (!ev) throw new Error("ProxyDeployed event missing");
  // do not hand back an address the next call cannot see yet (see sendTx)
  for (let i = 0; i < 10; i++) {
    const code = await ctx.publicClient.getCode({ address: ev.args.proxyAddress }).catch(() => undefined);
    if (code && code !== "0x") break;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return { resolver: ev.args.proxyAddress, tx };
}

/* ------------------------------------------------------------------ */
/* parent name                                                           */
/* ------------------------------------------------------------------ */

export async function isParentAvailable(ctx: FleetContext, label = ctx.parentLabel): Promise<boolean> {
  return ctx.publicClient.readContract({ address: ctx.addresses.ethRegistrar, abi: ethRegistrarAbi, functionName: "isAvailable", args: [label] });
}

/**
 * Register `<label>.eth` through the v2 ETHRegistrar: approve the payment
 * token (only if the allowance is short), commit, wait MIN_COMMITMENT_AGE,
 * register. Pass `subregistry` / `resolver` (deployed beforehand) to save the
 * later setSubregistry / setResolver transactions.
 */
export async function registerParent(
  ctx: FleetContext,
  p: {
    label?: string;
    durationSeconds: bigint | number;
    owner?: Address;
    subregistry?: Address;
    resolver?: Address;
    paymentToken?: Address;
    /** default: real-time sleep. Tests pass a time warp. */
    waitSeconds?: (seconds: number) => Promise<void>;
  },
): Promise<{ name: string; tokenId: bigint; price: bigint; txs: TxRecord[] }> {
  const label = p.label ?? ctx.parentLabel;
  const owner = p.owner ?? ctx.breeder.account.address;
  const token = p.paymentToken ?? ctx.addresses.paymentToken;
  const duration = BigInt(p.durationSeconds);
  const reg = ctx.addresses.ethRegistrar;
  const read = <T>(functionName: string, args: readonly unknown[] = []) =>
    ctx.publicClient.readContract({ address: reg, abi: ethRegistrarAbi, functionName, args } as never) as Promise<T>;

  if (!(await read<boolean>("isAvailable", [label]))) throw new Error(`${label}.eth is not available for registration`);
  const [base, premium] = await read<[bigint, bigint]>("getRegisterPrice", [label, duration, token]);
  const price = base + premium;
  const txs: TxRecord[] = [];

  const allowance = await ctx.publicClient.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [ctx.breeder.account.address, reg] });
  if (allowance < price) {
    txs.push((await sendTx(ctx, ctx.breeder, "parent.approve", { address: token, abi: erc20Abi, functionName: "approve", args: [reg, price] })).tx);
  }

  const secret = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  const sub = p.subregistry ?? zeroAddress;
  const res = p.resolver ?? zeroAddress;
  const commitment = await read<Hex>("makeCommitment", [label, owner, secret, sub, res, duration, zeroHash]);
  txs.push((await sendTx(ctx, ctx.breeder, "parent.commit", { address: reg, abi: ethRegistrarAbi, functionName: "commit", args: [commitment] })).tx);

  const minAge = Number(await read<bigint>("MIN_COMMITMENT_AGE"));
  await (p.waitSeconds ?? ((s) => new Promise((r) => setTimeout(r, s * 1000))))(minAge + 1);

  const { result, tx } = await sendTx(ctx, ctx.breeder, "parent.register", {
    address: reg,
    abi: ethRegistrarAbi,
    functionName: "register",
    args: [label, owner, secret, sub, res, duration, token, zeroHash],
  });
  txs.push(tx);
  return { name: `${label}.eth`, tokenId: result as bigint, price, txs };
}

/* ------------------------------------------------------------------ */
/* fleet registry (UserRegistry under the parent)                        */
/* ------------------------------------------------------------------ */

/** Deploy a UserRegistry proxy; the breeder gets every root role (REGISTRAR, UNREGISTER, RENEW, …). */
export async function deployFleetRegistry(ctx: FleetContext, salt?: bigint): Promise<{ registry: Address; tx: TxRecord }> {
  const init = encodeFunctionData({ abi: registryAbi, functionName: "initialize", args: [[{ account: ctx.breeder.account.address, roleBitmap: EAC_ALL_ROLES }]] });
  const { receipt, tx } = await sendTx(ctx, ctx.breeder, "fleetRegistry.deploy", {
    address: ctx.addresses.userRegistryFactory,
    abi: verifiableFactoryAbi,
    functionName: "deployProxy",
    args: [ctx.addresses.userRegistryImpl, salt ?? randomSalt(), init],
  });
  const ev = parseEventLogs({ abi: verifiableFactoryAbi, eventName: "ProxyDeployed", logs: receipt.logs }).find((l) =>
    isAddressEqual(l.args.sender, ctx.breeder.account.address),
  );
  if (!ev) throw new Error("ProxyDeployed event missing");
  ctx.fleetRegistry = ev.args.proxyAddress;
  return { registry: ev.args.proxyAddress, tx };
}

/**
 * Attach the fleet registry under the parent: reuse the parent's current
 * subregistry when the breeder already runs it, otherwise deploy one and
 * point the parent at it. Also records the canonical parent pointer.
 */
export async function ensureFleetRegistry(
  ctx: FleetContext,
  p: { setCanonicalParent?: boolean } = {},
): Promise<{ registry: Address; deployed: boolean; txs: TxRecord[] }> {
  const txs: TxRecord[] = [];
  const me = ctx.breeder.account.address;
  const current = await ctx.publicClient.readContract({ address: ctx.addresses.ethRegistry, abi: registryAbi, functionName: "getSubregistry", args: [ctx.parentLabel] });
  let registry: Address;
  let deployed = false;
  if (current !== zeroAddress) {
    const ok = await ctx.publicClient.readContract({
      address: current,
      abi: registryAbi,
      functionName: "hasRootRoles",
      args: [RegistryRoles.REGISTRAR | RegistryRoles.UNREGISTER, me],
    });
    if (!ok) throw new Error(`${parentName(ctx)} already has subregistry ${current} that the breeder cannot manage`);
    registry = current;
  } else {
    if (ctx.fleetRegistry) {
      registry = ctx.fleetRegistry; // deployed earlier (e.g. to pass into registerParent)
    } else {
      const d = await deployFleetRegistry(ctx);
      txs.push(d.tx);
      registry = d.registry;
    }
    deployed = true;
    txs.push(
      (await sendTx(ctx, ctx.breeder, "parent.setSubregistry", { address: ctx.addresses.ethRegistry, abi: registryAbi, functionName: "setSubregistry", args: [labelId(ctx.parentLabel), registry] }))
        .tx,
    );
  }
  if (p.setCanonicalParent ?? true) {
    const [parent, label] = await ctx.publicClient.readContract({ address: registry, abi: registryAbi, functionName: "getParent" });
    if (!isAddressEqual(parent, ctx.addresses.ethRegistry) || label !== ctx.parentLabel) {
      txs.push((await sendTx(ctx, ctx.breeder, "fleetRegistry.setParent", { address: registry, abi: registryAbi, functionName: "setParent", args: [ctx.addresses.ethRegistry, ctx.parentLabel] })).tx);
    }
  }
  ctx.fleetRegistry = registry;
  return { registry, deployed, txs };
}

function requireRegistry(ctx: FleetContext): Address {
  if (!ctx.fleetRegistry) throw new Error("fleet registry unknown: call ensureFleetRegistry first");
  return ctx.fleetRegistry;
}

/**
 * Give the parent name its own PermissionedResolver (records on the parent
 * node only; never a default record, or pruned children would inherit it).
 */
export async function setParentRecords(
  ctx: FleetContext,
  p: { text?: Record<string, string>; data?: Record<string, Hex> },
): Promise<{ resolver: Address; txs: TxRecord[] }> {
  const { resolver, tx } = await deployResolver(ctx, { name: parentName(ctx), text: p.text, data: p.data, op: "parent.resolver.deploy" });
  const set = await sendTx(ctx, ctx.breeder, "parent.setResolver", {
    address: ctx.addresses.ethRegistry,
    abi: registryAbi,
    functionName: "setResolver",
    args: [labelId(ctx.parentLabel), resolver],
  });
  return { resolver, txs: [tx, set.tx] };
}

/* ------------------------------------------------------------------ */
/* agents                                                                */
/* ------------------------------------------------------------------ */

export interface SpawnAgentParams {
  label: string;
  agentAddress: Address;
  text?: Record<string, string>;
  data?: Record<string, Hex>;
  /** text keys the agent may set on its own name (key-scoped ROLE_SET_TEXT) */
  agentSetterKeys?: string[];
  /** data keys the agent may set on its own name (key-scoped ROLE_SET_DATA) */
  agentDataSetterKeys?: string[];
  /**
   * Root ROLE_SET_DATA_ADMIN on the agent's own resolver: the agent manages
   * every data record of its name and can share single data keys with peers
   * (shareRight). Text records stay breeder-only except agentSetterKeys.
   */
  agentDataAdmin?: boolean;
  /** extra key-scoped grants, e.g. the parent agent may write a child's `x-lineage` */
  extraSetterGrants?: Array<{ account: Address; text?: string[]; data?: string[] }>;
  /** registry token owner (default: the agent). Gets `ownerRoles` on its token. */
  owner?: Address;
  /** registry roles for the token owner (default 0: the breeder's root roles do all the work) */
  ownerRoles?: bigint;
  /** default: the parent's expiry */
  expiry?: bigint;
  salt?: bigint;
}

export interface SpawnedAgent {
  label: string;
  name: string;
  node: Hex;
  resolver: Address;
  tokenId: bigint;
  txs: TxRecord[];
}

/**
 * Spawn `<label>.<parent>.eth`: deploy the agent's own PermissionedResolver
 * with all records in its initializer (1 tx), grant the agent's key-scoped
 * setter roles (1 multicall tx), register the label in the fleet registry
 * pointing at that resolver (1 tx).
 *
 * The grants cannot ride in the initializer: `initialize` runs with
 * msg.sender = VerifiableFactory, and `grantSetterRoles` checks the caller's
 * admin roles even while initializing (only `_checkRoles` is skipped).
 */
export async function spawnAgent(ctx: FleetContext, p: SpawnAgentParams): Promise<SpawnedAgent> {
  const registry = requireRegistry(ctx);
  const name = agentName(ctx, p.label);
  const state = await ctx.publicClient.readContract({ address: registry, abi: registryAbi, functionName: "getState", args: [labelId(p.label)] });
  if (state.status !== 0) throw new Error(`${name} is ${state.status === 2 ? "registered" : "reserved"}; prune it first`);

  const txs: TxRecord[] = [];
  const rootGrants = p.agentDataAdmin ? [{ account: p.agentAddress, roleBitmap: admin(ResolverRoles.SET_DATA) }] : [];
  const { resolver, tx } = await deployResolver(ctx, { name, text: p.text, data: p.data, rootGrants, salt: p.salt, op: "agent.resolver.deploy" });
  txs.push(tx);

  const grants: Hex[] = [];
  const grant = (account: Address, kind: RecordKind, keys: string[] = []) => {
    for (const key of keys)
      grants.push(encodeFunctionData({ abi: permissionedResolverAbi, functionName: "grantSetterRoles", args: [setterFor(kind, key), account] }));
  };
  grant(p.agentAddress, "text", p.agentSetterKeys);
  grant(p.agentAddress, "data", p.agentDataSetterKeys);
  for (const g of p.extraSetterGrants ?? []) {
    grant(g.account, "text", g.text);
    grant(g.account, "data", g.data);
  }
  if (grants.length) {
    txs.push((await sendTx(ctx, ctx.breeder, "agent.resolver.grants", { address: resolver, abi: permissionedResolverAbi, functionName: "multicall", args: [grants] })).tx);
  }

  const expiry =
    p.expiry ??
    (await ctx.publicClient.readContract({ address: ctx.addresses.ethRegistry, abi: registryAbi, functionName: "getExpiry", args: [labelId(ctx.parentLabel)] }));
  const reg = await sendTx(ctx, ctx.breeder, "agent.register", {
    address: registry,
    abi: registryAbi,
    functionName: "register",
    args: [p.label, p.owner ?? p.agentAddress, zeroAddress, resolver, p.ownerRoles ?? 0n, expiry],
  });
  txs.push(reg.tx);
  return { label: p.label, name, node: nodeOf(name), resolver, tokenId: reg.result as bigint, txs };
}

/**
 * Prune: `unregister(labelhash)` burns the token, sets expiry = now and bumps
 * the EAC version, so every registry role on the label dies. The orphaned
 * resolver keeps its records but nothing routes to it any more.
 */
export async function pruneAgent(ctx: FleetContext, label: string): Promise<{ tx: TxRecord }> {
  const registry = requireRegistry(ctx);
  const { tx } = await sendTx(ctx, ctx.breeder, "agent.prune", { address: registry, abi: registryAbi, functionName: "unregister", args: [labelId(label)] });
  return { tx };
}

/**
 * Extend (or revive) an agent's registration. Spawning with a short `expiry`
 * and renewing only the survivors makes pruning the default: an expired
 * label stops resolving with no transaction at all. Reviving an expired label
 * needs root ROLE_RENEW, which the breeder holds.
 */
export async function renewAgent(ctx: FleetContext, label: string, newExpiry: bigint): Promise<{ tx: TxRecord }> {
  const registry = requireRegistry(ctx);
  const { tx } = await sendTx(ctx, ctx.breeder, "agent.renew", { address: registry, abi: registryAbi, functionName: "renew", args: [labelId(label), newExpiry] });
  return { tx };
}

/** The agent's resolver, read fresh from the fleet registry (zero when pruned/expired). */
export async function getAgentResolver(ctx: FleetContext, label: string): Promise<Address> {
  return ctx.publicClient.readContract({ address: requireRegistry(ctx), abi: registryAbi, functionName: "getResolver", args: [label] });
}

async function requireAgentResolver(ctx: FleetContext, label: string): Promise<Address> {
  const r = await getAgentResolver(ctx, label);
  if (r === zeroAddress) throw new Error(`${agentName(ctx, label)} has no resolver (pruned or never spawned)`);
  return r;
}

/** Write one record of `label` as `writer` (agent, peer or breeder); EAC decides. */
export async function setRecordAs(
  ctx: FleetContext,
  writer: Wallet,
  p: { label: string; kind: RecordKind; key: string; value: string | Hex; op?: string },
): Promise<{ tx: TxRecord }> {
  const resolver = await requireAgentResolver(ctx, p.label);
  const dns = dnsEncode(agentName(ctx, p.label));
  const call: Call =
    p.kind === "text"
      ? { address: resolver, abi: permissionedResolverAbi, functionName: "setText", args: [dns, p.key, p.value] }
      : { address: resolver, abi: permissionedResolverAbi, functionName: "setData", args: [dns, p.key, p.value as Hex] };
  const { tx } = await sendTx(ctx, writer, p.op ?? `record.${p.kind}`, call);
  return { tx };
}

/** The agent edits one of its own delegated records. */
export function updateOwnRecord(ctx: FleetContext, agent: Wallet, label: string, key: string, value: string | Hex, kind: RecordKind = "text") {
  return setRecordAs(ctx, agent, { label, kind, key, value, op: `agent.update.${kind}` });
}

/** Breeder rewrites several records of an agent in one tx (genome mutation, ENSIP-25 link, …). */
export async function setAgentRecords(
  ctx: FleetContext,
  label: string,
  p: { text?: Record<string, string>; data?: Record<string, Hex>; op?: string },
): Promise<{ tx: TxRecord }> {
  const resolver = await requireAgentResolver(ctx, label);
  const calls = recordCalls(agentName(ctx, label), p.text, p.data);
  const { tx } = await sendTx(ctx, ctx.breeder, p.op ?? "breeder.setRecords", { address: resolver, abi: permissionedResolverAbi, functionName: "multicall", args: [calls] });
  return { tx };
}

/** Breeder grants extra key-scoped rights on an agent's resolver. */
export async function grantRecordRights(
  ctx: FleetContext,
  label: string,
  p: { account: Address; text?: string[]; data?: string[] },
): Promise<{ tx: TxRecord }> {
  const resolver = await requireAgentResolver(ctx, label);
  const calls = [
    ...(p.text ?? []).map((k) => encodeFunctionData({ abi: permissionedResolverAbi, functionName: "grantSetterRoles", args: [setterFor("text", k), p.account] })),
    ...(p.data ?? []).map((k) => encodeFunctionData({ abi: permissionedResolverAbi, functionName: "grantSetterRoles", args: [setterFor("data", k), p.account] })),
  ];
  const { tx } = await sendTx(ctx, ctx.breeder, "breeder.grant", { address: resolver, abi: permissionedResolverAbi, functionName: "multicall", args: [calls] });
  return { tx };
}

/**
 * Agent-to-agent sharing. `fromAgent` grants `toAgent` the right to write one
 * record of `fromLabel`'s name. EAC only lets an account grant a role it holds
 * the ADMIN of, and on a PermissionedResolver admin can only exist on the root
 * resource (grantSetterRoles grants the plain role, generic grantRoles always
 * reverts). So the sharer needs root ROLE_<kind>_ADMIN on its own resolver:
 * spawn with `agentDataAdmin: true` and share `data` keys. Sharing a text key
 * reverts EACCannotGrantRoles unless the breeder made the agent text admin,
 * which would also let it rewrite its endpoints and registry link.
 */
export async function shareRight(
  ctx: FleetContext,
  p: { fromAgent: Wallet; fromLabel: string; toAgent: Address; key: string; kind?: RecordKind },
): Promise<{ tx: TxRecord }> {
  const resolver = await requireAgentResolver(ctx, p.fromLabel);
  const { tx } = await sendTx(ctx, p.fromAgent, "agent.shareRight", {
    address: resolver,
    abi: permissionedResolverAbi,
    functionName: "grantSetterRoles",
    args: [setterFor(p.kind ?? "data", p.key), p.toAgent],
  });
  return { tx };
}

/** Undo a key-scoped grant (by the sharer, or by the breeder). */
export async function revokeRight(
  ctx: FleetContext,
  p: { by: Wallet; label: string; account: Address; key: string; kind?: RecordKind },
): Promise<{ tx: TxRecord }> {
  const resolver = await requireAgentResolver(ctx, p.label);
  const { tx } = await sendTx(ctx, p.by, "revokeRight", {
    address: resolver,
    abi: permissionedResolverAbi,
    functionName: "revokeRoles",
    args: [keyResource(p.key), roleForKind(p.kind ?? "data"), p.account],
  });
  return { tx };
}

/** Can `account` write `key` of `label` right now? (root OR key-scoped role) */
export async function canWrite(ctx: FleetContext, label: string, account: Address, key: string, kind: RecordKind = "text"): Promise<boolean> {
  const resolver = await getAgentResolver(ctx, label);
  if (resolver === zeroAddress) return false;
  return ctx.publicClient.readContract({ address: resolver, abi: permissionedResolverAbi, functionName: "hasRoles", args: [keyResource(key), roleForKind(kind), account] });
}

/** Bound helpers for one fleet. */
export function fleetNamespace(ctx: FleetContext) {
  return {
    ctx,
    name: () => parentName(ctx),
    agentName: (label: string) => agentName(ctx, label),
    registerParent: (p: Parameters<typeof registerParent>[1]) => registerParent(ctx, p),
    ensureFleetRegistry: (p?: Parameters<typeof ensureFleetRegistry>[1]) => ensureFleetRegistry(ctx, p),
    setParentRecords: (p: Parameters<typeof setParentRecords>[1]) => setParentRecords(ctx, p),
    spawnAgent: (p: SpawnAgentParams) => spawnAgent(ctx, p),
    pruneAgent: (label: string) => pruneAgent(ctx, label),
    renewAgent: (label: string, newExpiry: bigint) => renewAgent(ctx, label, newExpiry),
    updateOwnRecord: (agent: Wallet, label: string, key: string, value: string | Hex, kind?: RecordKind) => updateOwnRecord(ctx, agent, label, key, value, kind),
    setRecordAs: (writer: Wallet, p: Parameters<typeof setRecordAs>[2]) => setRecordAs(ctx, writer, p),
    setAgentRecords: (label: string, p: Parameters<typeof setAgentRecords>[2]) => setAgentRecords(ctx, label, p),
    grantRecordRights: (label: string, p: Parameters<typeof grantRecordRights>[2]) => grantRecordRights(ctx, label, p),
    shareRight: (p: Parameters<typeof shareRight>[1]) => shareRight(ctx, p),
    revokeRight: (p: Parameters<typeof revokeRight>[1]) => revokeRight(ctx, p),
    canWrite: (label: string, account: Address, key: string, kind?: RecordKind) => canWrite(ctx, label, account, key, kind),
    getAgentResolver: (label: string) => getAgentResolver(ctx, label),
  };
}
export type FleetNamespace = ReturnType<typeof fleetNamespace>;
