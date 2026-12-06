import {
  type Address,
  BaseError,
  ContractFunctionRevertedError,
  type Hex,
  domainSeparator,
  encodeFunctionData,
  erc20Abi,
  isAddressEqual,
  keccak256,
  toHex,
  zeroAddress,
} from "viem";
import { getEnsText } from "viem/actions";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  ENSIP28_CONSENT_TYPEHASH,
  ERC8004_IDENTITY_REGISTRY,
  EAC_ALL_ROLES,
  type FleetContext,
  RegistryRoles,
  ResolverRoles,
  type SpawnedAgent,
  type TxRecord,
  admin,
  agentName,
  build8004RegistrationFile,
  canWrite,
  createFleetContext,
  dnsEncode,
  encodeErc7930,
  ensip25Key,
  ensip26Records,
  ensip27Class,
  ensip28Records,
  ensip31PaymentPreference,
  ensureFleetRegistry,
  erc8004IdentityAbi,
  ethRegistrarAbi,
  getAgentResolver,
  grantRecordRights,
  hederaEntityToEvmAddress,
  keyResource,
  labelId,
  link8004ToEns,
  parentName,
  parseEnsip31PaymentPreference,
  permissionedResolverAbi,
  pruneAgent,
  register8004Agent,
  registerParent,
  registryAbi,
  renewAgent,
  resolveAgent,
  revokeRight,
  sendTx,
  setParentRecords,
  setRecordAs,
  setterFor,
  shareRight,
  signEnsip28Consent,
  spawnAgent,
  toDataUri,
  universalResolverAbi,
  updateOwnRecord,
  verifiableFactoryAbi,
  verifyEnsip28Consent,
} from "../src/index.js";
import { accountChainClients, ethUsd, forkClients, fundUsdc, gasTable, warp } from "./helpers.js";

const rpcUrl = inject("rpcUrl");
const { publicClient, testClient, wallet, breeder } = forkClients(rpcUrl);

/** goingconcern.eth itself is a v1 name held by a third party (see NOTES.md); the label is configurable. */
// going-concern.eth is live on mainnet now: the fork registers a fresh parent of its own
const FLEET_LABEL = process.env.FLEET_LABEL ?? `gc-fork-${Date.now().toString(36)}`;
const SITE = process.env.FLEET_SITE ?? `https://${FLEET_LABEL}.example`;
const YEAR = 365n * 86400n;

const txs: TxRecord[] = [];
let ctx: FleetContext;

const agentA = wallet();
const agentB = wallet();
const agentB2 = wallet(); // the fresh agent that re-grows the pruned label
const outsider = wallet();

const AGENT_KEYS = ["x-price", "x-status", "agent-context"];
const USDC_HEDERA = hederaEntityToEvmAddress("0.0.456858");

let a: SpawnedAgent;
let b: SpawnedAgent;
let parentResolver: Address;
let now: bigint;

/** Assert a contract call reverts with the named custom error (decoded by viem from the ABI). */
async function expectRevert(p: Promise<unknown>, errorName: string) {
  try {
    await p;
  } catch (e) {
    const err = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : undefined;
    expect(err, (e as Error).message).toBeInstanceOf(ContractFunctionRevertedError);
    expect((err as ContractFunctionRevertedError).data?.errorName).toBe(errorName);
    return;
  }
  throw new Error(`expected revert ${errorName}, but the call succeeded`);
}

function agentContext(name: string, species: string, regKeys: string[] = []) {
  return [
    `# ${name}`,
    `A self-funding ${species} business in the ${FLEET_LABEL} fleet. It sells per-call inference and pays its own costs; if its books go negative it is pruned.`,
    `Reach it over MCP or A2A (see agent-endpoint records). Pay it in USDC or HBAR on Hedera (payment-preference).`,
    ...(regKeys.length ? ["", "Registrations:", ...regKeys.map((k) => `- ${k}`)] : []),
  ].join("\n");
}

async function agentRecords(label: string, signer: ReturnType<typeof wallet>, gen: number, parent?: string) {
  const name = agentName(ctx, label);
  const expiresAt = now + 180n * 86400n;
  const proofs = await Promise.all(
    [295, 8453].map((accountChainId) => signEnsip28Consent({ signer: signer.account as never, name, ensChainId: 1, accountChainId, expiresAt })),
  );
  const genome = { species: "merchant", upstream: "telnyx/llama-3.3-70b", priceMicros: 1500, maxTokens: 512, priceStep: 1.1, reserveRatio: 0.2, product: "general" };
  return {
    text: {
      ...ensip27Class("Agent"),
      ...ensip26Records({
        context: agentContext(name, "merchant"),
        endpoints: { web: `${SITE}/agents/${label}`, mcp: `${SITE}/mcp/${label}`, a2a: `${SITE}/a2a/${label}/.well-known/agent-card.json` },
      }),
      "x-genome": JSON.stringify(genome),
      "x-generation": String(gen),
      ...(parent ? { "x-parent": parent } : {}),
      "x-books": "0.0.7000001",
      "x-price": "1500",
      "x-status": "alive",
      "x-species": "merchant",
    },
    data: {
      ...ensip28Records(proofs),
      "payment-preference": ensip31PaymentPreference([{ chainId: 295, asset: USDC_HEDERA }, { chainId: 295 }]),
    } as Record<string, Hex>,
  };
}

beforeAll(async () => {
  ctx = createFleetContext({ publicClient, breeder, parentLabel: FLEET_LABEL, onTx: (t) => txs.push(t) });
  for (const w of [breeder, agentA, agentB, agentB2, outsider]) await testClient.setBalance({ address: w.account.address, value: 10n ** 18n });
  now = (await publicClient.getBlock()).timestamp;
});

afterAll(async () => {
  if (!txs.length) return;
  const price = await ethUsd(publicClient);
  const block = await publicClient.getBlock();
  const baseFeeGwei = Number(block.baseFeePerGas ?? 0n) / 1e9;
  console.log(`\nGAS REPORT (fork block ${block.number}, base fee ${baseFeeGwei.toFixed(4)} gwei)\n${gasTable(txs, price, [0.07, 0.5])}\n`);
});

describe("ENSv2 agent fleet on a mainnet fork", () => {
  it("fork carries the ENSv2 + ERC-8004 deployments we target", async () => {
    for (const [k, addr] of Object.entries(ctx.addresses)) {
      const code = await publicClient.getCode({ address: addr });
      expect(code && code.length > 2, `${k} ${addr} has no code`).toBe(true);
    }
    const reg = ERC8004_IDENTITY_REGISTRY[1]!;
    expect(await publicClient.readContract({ address: reg, abi: erc8004IdentityAbi, functionName: "getVersion" })).toBe("2.0.0");
    expect(await publicClient.readContract({ address: reg, abi: erc8004IdentityAbi, functionName: "name" })).toBe("AgentIdentity");
    // goingconcern.eth is not registrable in v2 (v1 name held elsewhere); log the fact, do not fail on it
    const gc = await publicClient.readContract({ address: ctx.addresses.ethRegistrar, abi: ethRegistrarAbi, functionName: "isAvailable", args: ["goingconcern"] });
    console.log(`goingconcern.eth available on v2 ETHRegistrar: ${gc}; fleet label used here: ${FLEET_LABEL}.eth`);
  });

  it("registers the parent .eth name through the v2 ETHRegistrar (USDC)", async () => {
    await fundUsdc(rpcUrl, ctx.addresses.paymentToken, breeder.account.address, 100_000_000n);
    const before = await publicClient.readContract({ address: ctx.addresses.paymentToken, abi: erc20Abi, functionName: "balanceOf", args: [breeder.account.address] });
    const r = await registerParent(ctx, { durationSeconds: YEAR, waitSeconds: warp(testClient) });
    const after = await publicClient.readContract({ address: ctx.addresses.paymentToken, abi: erc20Abi, functionName: "balanceOf", args: [breeder.account.address] });
    expect(before - after).toBe(r.price);
    console.log(`${r.name}: ${Number(r.price) / 1e6} USDC for 1 year`);
    const owner = await publicClient.readContract({ address: ctx.addresses.ethRegistry, abi: registryAbi, functionName: "ownerOf", args: [r.tokenId] });
    expect(isAddressEqual(owner, breeder.account.address)).toBe(true);
    now = (await publicClient.getBlock()).timestamp;
  });

  it("attaches a fleet UserRegistry under the parent", async () => {
    const r = await ensureFleetRegistry(ctx);
    expect(r.deployed).toBe(true);
    const sub = await publicClient.readContract({ address: ctx.addresses.ethRegistry, abi: registryAbi, functionName: "getSubregistry", args: [FLEET_LABEL] });
    expect(isAddressEqual(sub, r.registry)).toBe(true);
    expect(
      await publicClient.readContract({ address: r.registry, abi: registryAbi, functionName: "hasRootRoles", args: [RegistryRoles.REGISTRAR | RegistryRoles.UNREGISTER | admin(RegistryRoles.REGISTRAR), breeder.account.address] }),
    ).toBe(true);
    const [p, l] = await publicClient.readContract({ address: r.registry, abi: registryAbi, functionName: "getParent" });
    expect(isAddressEqual(p, ctx.addresses.ethRegistry) && l === FLEET_LABEL).toBe(true);
    // idempotent
    expect((await ensureFleetRegistry(ctx)).txs).toHaveLength(0);
  });

  it("gives the parent a Group resolver with no default record", async () => {
    const r = await setParentRecords(ctx, {
      text: {
        ...ensip27Class("Group"),
        description: "A fleet of self-funding agent businesses. Members live one level down.",
        url: SITE,
      },
    });
    parentResolver = r.resolver;
    const cls = await getEnsText(publicClient, { name: parentName(ctx), key: "class" });
    expect(cls).toBe("Group");
    // no default (root 0x00) record: an unknown child must not inherit anything
    expect(await publicClient.readContract({ address: parentResolver, abi: permissionedResolverAbi, functionName: "getRecordId", args: ["0x0000000000000000000000000000000000000000000000000000000000000000"] })).toBe(0n);
  });

  it("documents: key-scoped grants cannot ride inside the resolver initializer", async () => {
    // initialize() runs with msg.sender = VerifiableFactory; grantSetterRoles checks the caller's admin even while initializing
    const init = encodeFunctionData({
      abi: permissionedResolverAbi,
      functionName: "initialize",
      args: [[{ account: breeder.account.address, roleBitmap: EAC_ALL_ROLES }], [encodeFunctionData({ abi: permissionedResolverAbi, functionName: "grantSetterRoles", args: [setterFor("text", "x-price"), agentA.account.address] })]],
    });
    await expect(
      publicClient.simulateContract({
        address: ctx.addresses.verifiableFactory,
        abi: verifiableFactoryAbi,
        functionName: "deployProxy",
        args: [ctx.addresses.permissionedResolverImpl, 1n, init],
        account: breeder.account,
      }),
    ).rejects.toThrow();
  });

  it("spawns two agents, each with its own resolver, full records and key-scoped rights", async () => {
    const ra = await agentRecords("g0-ash", agentA, 0);
    a = await spawnAgent(ctx, { label: "g0-ash", agentAddress: agentA.account.address, ...ra, agentSetterKeys: AGENT_KEYS, agentDataAdmin: true });
    const rb = await agentRecords("g0-birch", agentB, 0);
    b = await spawnAgent(ctx, { label: "g0-birch", agentAddress: agentB.account.address, ...rb, agentSetterKeys: AGENT_KEYS, agentDataAdmin: true });
    expect(a.txs.map((t) => t.op)).toEqual(["agent.resolver.deploy", "agent.resolver.grants", "agent.register"]);
    expect(isAddressEqual(a.resolver, b.resolver)).toBe(false);
    for (const k of AGENT_KEYS) expect(await canWrite(ctx, "g0-ash", agentA.account.address, k)).toBe(true);
    expect(await canWrite(ctx, "g0-ash", agentA.account.address, "agent-endpoint[web]")).toBe(false);
    expect(await canWrite(ctx, "g0-ash", agentB.account.address, "x-price")).toBe(false);
    // the agent holds its registry token but no registry roles: the breeder's root roles do the pruning
    const owner = await publicClient.readContract({ address: ctx.fleetRegistry!, abi: registryAbi, functionName: "getOwner", args: [labelId("g0-ash")] });
    expect(isAddressEqual(owner, agentA.account.address)).toBe(true);
    expect(await publicClient.readContract({ address: ctx.fleetRegistry!, abi: registryAbi, functionName: "roles", args: [labelId("g0-ash"), agentA.account.address] })).toBe(0n);
    // third-party resolution through the Universal Resolver (viem, nothing of ours)
    expect(await getEnsText(publicClient, { name: a.name, key: "agent-endpoint[mcp]" })).toBe(`${SITE}/mcp/g0-ash`);
    expect(await getEnsText(publicClient, { name: b.name, key: "class" })).toBe("Agent");
  });

  it("an agent edits its own x-price", async () => {
    await updateOwnRecord(ctx, agentA, "g0-ash", "x-price", "1800");
    await updateOwnRecord(ctx, agentA, "g0-ash", "x-status", "repricing");
    expect(await getEnsText(publicClient, { name: a.name, key: "x-price" })).toBe("1800");
  });

  it("an agent cannot touch records it was not delegated, nor another agent's name", async () => {
    // own endpoint: breeder-only
    await expectRevert(updateOwnRecord(ctx, agentA, "g0-ash", "agent-endpoint[web]", "https://evil.example"), "EACUnauthorizedAccountRoles");
    // another agent's x-price: A has no role on B's resolver
    await expectRevert(setRecordAs(ctx, agentA, { label: "g0-birch", kind: "text", key: "x-price", value: "1" }), "EACUnauthorizedAccountRoles");
    // genome: breeder-only
    await expectRevert(updateOwnRecord(ctx, agentA, "g0-ash", "x-genome", "{}"), "EACUnauthorizedAccountRoles");
    // cannot escalate: root text role, or re-share a text key it only holds the plain role for
    await expectRevert(
      sendTx(ctx, agentA, "x", { address: a.resolver, abi: permissionedResolverAbi, functionName: "grantRootRoles", args: [ResolverRoles.SET_TEXT, agentA.account.address] }),
      "EACCannotGrantRoles",
    );
    await expectRevert(shareRight(ctx, { fromAgent: agentA, fromLabel: "g0-ash", toAgent: agentB.account.address, key: "x-price", kind: "text" }), "EACCannotGrantRoles");

    // and it really reverts on chain, not just in simulation
    const hash = await agentA.writeContract({
      address: a.resolver,
      abi: permissionedResolverAbi,
      functionName: "setText",
      args: [dnsEncode(a.name), "agent-endpoint[web]", "https://evil.example"],
      gas: 200_000n,
    });
    const rcpt = await publicClient.waitForTransactionReceipt({ hash });
    expect(rcpt.status).toBe("reverted");
    expect(await getEnsText(publicClient, { name: a.name, key: "agent-endpoint[web]" })).toBe(`${SITE}/agents/g0-ash`);
  });

  it("agents share a single record right with each other (data drawer)", async () => {
    // A is root SET_DATA admin on its own resolver; it lets B write one data key on A's name
    await shareRight(ctx, { fromAgent: agentA, fromLabel: "g0-ash", toAgent: agentB.account.address, key: "x-peer-review", kind: "data" });
    expect(await canWrite(ctx, "g0-ash", agentB.account.address, "x-peer-review", "data")).toBe(true);
    await setRecordAs(ctx, agentB, { label: "g0-ash", kind: "data", key: "x-peer-review", value: "0x01", op: "peer.write" });
    // only that key
    await expectRevert(setRecordAs(ctx, agentB, { label: "g0-ash", kind: "data", key: "payment-preference", value: "0x" }), "EACUnauthorizedAccountRoles");
    await expectRevert(setRecordAs(ctx, agentB, { label: "g0-ash", kind: "text", key: "x-price", value: "1" }), "EACUnauthorizedAccountRoles");
    // B cannot pass it on (plain role, no admin)
    await expectRevert(shareRight(ctx, { fromAgent: agentB, fromLabel: "g0-ash", toAgent: outsider.account.address, key: "x-peer-review", kind: "data" }), "EACCannotGrantRoles");
    // caveat of the data drawer: a root admin can also revoke the breeder's data roles (simulated only)
    await expect(
      publicClient.simulateContract({
        address: a.resolver,
        abi: permissionedResolverAbi,
        functionName: "revokeRootRoles",
        args: [ResolverRoles.SET_DATA | admin(ResolverRoles.SET_DATA), breeder.account.address],
        account: agentA.account,
      }),
    ).resolves.toBeTruthy();
    // ... but not the text roles
    await expectRevert(
      publicClient.simulateContract({ address: a.resolver, abi: permissionedResolverAbi, functionName: "revokeRootRoles", args: [ResolverRoles.SET_TEXT, breeder.account.address], account: agentA.account }),
      "EACCannotRevokeRoles",
    );
    // A takes it back
    await revokeRight(ctx, { by: agentA, label: "g0-ash", account: agentB.account.address, key: "x-peer-review", kind: "data" });
    await expectRevert(setRecordAs(ctx, agentB, { label: "g0-ash", kind: "data", key: "x-peer-review", value: "0x02" }), "EACUnauthorizedAccountRoles");
  });

  it("registers both agents in ERC-8004 and links them with ENSIP-25", async () => {
    const registry = ERC8004_IDENTITY_REGISTRY[1]!;
    const file = (label: string, name: string) => (agentId: bigint) =>
      toDataUri(
        build8004RegistrationFile({
          name: label,
          description: `Self-funding merchant agent ${name}`,
          ensName: name,
          endpoints: { web: `${SITE}/agents/${label}`, mcp: `${SITE}/mcp/${label}`, a2a: `${SITE}/a2a/${label}/.well-known/agent-card.json` },
          x402Support: true,
          registration: { chainId: 1, registry, agentId },
        }),
      );
    // A registers itself (owns its 8004 NFT)
    const ra = await register8004Agent({ publicClient, registrant: agentA, registry, agentURI: file("g0-ash", a.name), onTx: (t) => txs.push(t) });
    // B: the breeder pays and owns, B's key signs AgentWalletSet so agentWallet = B
    const rb = await register8004Agent({ publicClient, registrant: breeder, registry, agentURI: file("g0-birch", b.name), agentWallet: agentB.account as never, onTx: (t) => txs.push(t) });
    expect(isAddressEqual(await publicClient.readContract({ address: registry, abi: erc8004IdentityAbi, functionName: "getAgentWallet", args: [rb.agentId] }), agentB.account.address)).toBe(true);

    for (const [ag, r] of [[a, ra], [b, rb]] as const) {
      const { key } = await link8004ToEns(ctx, { label: ag.label, chainId: 1, registry, agentId: r.agentId, context: (k) => agentContext(ag.name, "merchant", [k]) });
      expect(key).toBe(`agent-registration[${encodeErc7930({ chainId: 1, address: registry })}][${r.agentId}]`);
      expect(key.startsWith("agent-registration[0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432][")).toBe(true);
      expect(await getEnsText(publicClient, { name: ag.name, key })).toBe("1");
    }
  });

  it("resolveAgent returns typed, verified records via the Universal Resolver", async () => {
    const r = await resolveAgent(publicClient, a.name, { accountClients: accountChainClients(), now: (await publicClient.getBlock()).timestamp });
    expect(r.exists).toBe(true);
    expect(r.ownResolver).toBe(true);
    expect(isAddressEqual(r.resolver!, a.resolver)).toBe(true);
    expect(r.class).toBe("Agent");
    expect(r.endpoints).toEqual({ web: `${SITE}/agents/g0-ash`, mcp: `${SITE}/mcp/g0-ash`, a2a: `${SITE}/a2a/g0-ash/.well-known/agent-card.json` });
    expect(r.fleet).toMatchObject({ price: "1800", status: "repricing", generation: 0, species: "merchant", books: "0.0.7000001" });
    expect((r.fleet.genome as { priceMicros: number }).priceMicros).toBe(1500);
    expect(r.registrations).toHaveLength(1);
    expect(r.registrations[0]!.verified).toBe(true);
    expect(r.registrations[0]!.registrySide).toMatchObject({ exists: true, namesThisEns: true, file: "data" });
    expect(r.accounts).toHaveLength(2);
    for (const acc of r.accounts) {
      expect(acc.valid, acc.reason).toBe(true);
      expect(acc.method).toBe("ecrecover");
      expect(acc.codeChecked).toBe(!process.env.SKIP_REMOTE_ACCOUNT_CHAINS); // getCode ran on Hedera 295 / Base 8453
      expect(isAddressEqual(acc.account, agentA.account.address)).toBe(true);
    }
    expect(r.accounts.map((x) => x.chainId).sort()).toEqual([295, 8453]);
    expect(r.paymentPreference).toEqual([
      { chainId: 295, address: USDC_HEDERA },
      { chainId: 295, address: null },
    ]);
    console.log("resolveAgent(g0-ash):", JSON.stringify({ ...r, text: undefined, data: undefined, context: r.context?.slice(0, 60) }, (_, v) => (typeof v === "bigint" ? v.toString() : v), 1).slice(0, 1800));

    // a consent proof copied onto another name fails (node is inside the signed struct)
    const proofKey = `accounts[295][${agentA.account.address.toLowerCase()}]`;
    const copied = await verifyEnsip28Consent({ name: b.name, ensChainId: 1, accountChainId: 295, account: agentA.account.address, proof: r.data[proofKey], now });
    expect(copied.valid).toBe(false);
    // and on another chain id
    const otherChain = await verifyEnsip28Consent({ name: a.name, ensChainId: 1, accountChainId: 10, account: agentA.account.address, proof: r.data[proofKey], now });
    expect(otherChain.valid).toBe(false);
  });

  it("a parent agent can be granted a right over its child's lineage record", async () => {
    const rc = await agentRecords("g1-ash-1", wallet(), 1, "g0-ash");
    const child = await spawnAgent(ctx, {
      label: "g1-ash-1",
      agentAddress: outsider.account.address,
      ...rc,
      agentSetterKeys: AGENT_KEYS,
      extraSetterGrants: [{ account: agentA.account.address, text: ["x-lineage"] }],
    });
    await setRecordAs(ctx, agentA, { label: "g1-ash-1", kind: "text", key: "x-lineage", value: "g0-ash: forked with priceStep 1.1 -> 1.15", op: "parent.writeChildLineage" });
    const r = await resolveAgent(publicClient, child.name, { now });
    expect(r.fleet.parent).toBe("g0-ash");
    expect(r.fleet.lineage).toContain("forked");
    await expectRevert(setRecordAs(ctx, agentA, { label: "g1-ash-1", kind: "text", key: "x-price", value: "1" }), "EACUnauthorizedAccountRoles");
  });

  it("prunes an agent: the name stops resolving and nothing falls back to the parent", async () => {
    const { tx } = await pruneAgent(ctx, "g0-birch");
    expect(tx.gasUsed).toBeGreaterThan(0n);
    const state = await publicClient.readContract({ address: ctx.fleetRegistry!, abi: registryAbi, functionName: "getState", args: [labelId("g0-birch")] });
    expect(state.status).toBe(0); // AVAILABLE
    expect(await getAgentResolver(ctx, "g0-birch")).toBe(zeroAddress);

    // the UR falls back to the nearest ancestor resolver (the parent's) with a non-zero offset ...
    const [res, , offset] = await publicClient.readContract({ address: ctx.addresses.universalResolver, abi: universalResolverAbi, functionName: "findResolver", args: [dnsEncode(b.name)] });
    expect(isAddressEqual(res, parentResolver)).toBe(true);
    expect(offset > 0n).toBe(true);
    // ... which has no record for the child and no default record: every key is empty
    for (const key of ["class", "agent-context", "agent-endpoint[mcp]", "x-price", "x-genome"]) {
      expect(await getEnsText(publicClient, { name: b.name, key })).toBeNull();
    }
    const r = await resolveAgent(publicClient, b.name, { now });
    expect(r.exists).toBe(false);
    expect(r.ownResolver).toBe(false);
    expect(r.class).toBeUndefined();
    expect(r.accounts).toHaveLength(0);
    expect(r.registrations).toHaveLength(0);
    expect(r.paymentPreference).toEqual([]);
    // the agent can no longer reach a resolver through the registry
    await expect(updateOwnRecord(ctx, agentB, "g0-birch", "x-price", "1")).rejects.toThrow(/no resolver/);
    // parent still fine
    expect(await getEnsText(publicClient, { name: parentName(ctx), key: "class" })).toBe("Group");
  });

  it("re-spawns the pruned label fresh: new resolver, new token, no old roles", async () => {
    const oldResolver = b.resolver;
    const oldToken = b.tokenId;
    const rb2 = await agentRecords("g0-birch", agentB2, 0);
    const b2 = await spawnAgent(ctx, { label: "g0-birch", agentAddress: agentB2.account.address, ...rb2, agentSetterKeys: AGENT_KEYS });
    expect(isAddressEqual(b2.resolver, oldResolver)).toBe(false);
    expect(b2.tokenId).not.toBe(oldToken);
    // old agent: no role on the new resolver, no role on the new token
    expect(await canWrite(ctx, "g0-birch", agentB.account.address, "x-price")).toBe(false);
    await expectRevert(updateOwnRecord(ctx, agentB, "g0-birch", "x-price", "1"), "EACUnauthorizedAccountRoles");
    expect(await publicClient.readContract({ address: ctx.fleetRegistry!, abi: registryAbi, functionName: "roles", args: [labelId("g0-birch"), agentB.account.address] })).toBe(0n);
    // old ENSIP-25 link and old accounts are gone with the old resolver
    const r = await resolveAgent(publicClient, b2.name, { now: (await publicClient.getBlock()).timestamp });
    expect(r.exists).toBe(true);
    expect(isAddressEqual(r.resolver!, b2.resolver)).toBe(true);
    expect(r.registrations).toHaveLength(0);
    expect(r.accounts.every((x) => isAddressEqual(x.account, agentB2.account.address) && x.valid)).toBe(true);
    // the new agent works
    await updateOwnRecord(ctx, agentB2, "g0-birch", "x-price", "1200");
    expect(await getEnsText(publicClient, { name: b2.name, key: "x-price" })).toBe("1200");
    // breeder can still add rights later (evolution)
    await grantRecordRights(ctx, "g0-birch", { account: agentB2.account.address, text: ["x-lineage"] });
    expect(await canWrite(ctx, "g0-birch", agentB2.account.address, "x-lineage")).toBe(true);
    // key-scoped resource is keccak256(key)
    expect(
      await publicClient.readContract({ address: b2.resolver, abi: permissionedResolverAbi, functionName: "roles", args: [keyResource("x-price"), agentB2.account.address] }),
    ).toBe(ResolverRoles.SET_TEXT);
  });

  it("an expired (not unregistered) agent stops resolving; the breeder can revive it", async () => {
    const t0 = (await publicClient.getBlock()).timestamp;
    const rm = await agentRecords("g0-moss", wallet(), 0);
    const m = await spawnAgent(ctx, { label: "g0-moss", agentAddress: outsider.account.address, ...rm, agentSetterKeys: ["x-price"], expiry: t0 + 3600n });
    expect((await resolveAgent(publicClient, m.name, { now: t0 })).exists).toBe(true);
    await warp(testClient)(7200);
    const st = await publicClient.readContract({ address: ctx.fleetRegistry!, abi: registryAbi, functionName: "getState", args: [labelId("g0-moss")] });
    expect(st.status).toBe(0); // AVAILABLE, token still minted until re-registration
    expect(await getAgentResolver(ctx, "g0-moss")).toBe(zeroAddress);
    const dead = await resolveAgent(publicClient, m.name);
    expect(dead.exists).toBe(false);
    expect(dead.ownResolver).toBe(false);
    expect(await getEnsText(publicClient, { name: m.name, key: "agent-context" })).toBeNull();
    // revive: root ROLE_RENEW
    const t1 = (await publicClient.getBlock()).timestamp;
    await renewAgent(ctx, "g0-moss", t1 + 86400n);
    const alive = await resolveAgent(publicClient, m.name, { now: t1 });
    expect(alive.exists).toBe(true);
    expect(isAddressEqual(alive.resolver!, m.resolver)).toBe(true);
  });

  it("ENSIP helpers match the spec vectors", () => {
    expect(encodeErc7930({ chainId: 1, address: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" })).toBe("0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432");
    expect(ensip25Key(1, "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432", 167)).toBe("agent-registration[0x000100000101148004a169fb4a3325136eb29fa0ceb6d2e539a432][167]");
    expect(
      ensip31PaymentPreference([
        { chainId: 1, asset: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" },
        { chainId: 8453, asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
        { chainId: 1 },
      ]),
    ).toBe("0x00010000010114a0b86991c6218b36c1d19d4a2e9eb0ce3606eb480001000002210514833589fcd6edb6e08f4c7c32d4f71b54bda0291300010000010100");
    expect(ensip31PaymentPreference([{ chainId: 295 }])).toBe("0x0001000002012700");
    expect(ensip31PaymentPreference([{ chainId: 295, asset: USDC_HEDERA }])).toBe("0x0001000002012714000000000000000000000000000000000006f89a");
    expect(USDC_HEDERA.toLowerCase()).toBe("0x000000000000000000000000000000000006f89a");
    // ENSIP-28 typehash + domain separators from the spec
    expect(keccak256(toHex("Consent(bytes32 node,uint256 accountChainId,address account,uint256 expiresAt)"))).toBe(ENSIP28_CONSENT_TYPEHASH);
    expect(domainSeparator({ domain: { name: "ENS Name Owned Accounts", version: "1", chainId: 1 } })).toBe("0xefbd5fd6831eeaf1b039217878898cb25c5afb12a1789321e1e4b870d56bdab0");
    expect(domainSeparator({ domain: { name: "ENS Name Owned Accounts", version: "1", chainId: 11155111 } })).toBe("0x0e8de794261382cbb6e04b05bebc36d7e32e3461ee7f992d81fb7236a1419cd6");
    // malformed ENSIP-31 record is ignored as a whole
    expect(parseEnsip31PaymentPreference("0x00010000020127")).toBeNull();
  });
});
