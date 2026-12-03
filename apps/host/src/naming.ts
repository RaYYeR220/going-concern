import { publicError } from "./errors.js";
import { createPublicClient, createWalletClient, http, parseEther, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
import {
  createFleetContext,
  ensureFleetRegistry,
  isParentAvailable,
  registerParent,
  setParentRecords,
  ensip26Records,
  ensip27Class,
  ensip28Records,
  ensip31PaymentPreference,
  hederaEntityToEvmAddress,
  link8004ToEns,
  pruneAgent,
  register8004Agent,
  build8004RegistrationFile,
  signEnsip28Consent,
  spawnAgent,
  updateOwnRecord,
  type FleetContext,
} from "@going-concern/ens";
import type { NamingPort } from "./breeder.js";
import type { Config } from "./config.js";
import { describeGenome } from "./genetics.js";
import type { AgentRow, Store } from "./store.js";

/** records an agent may edit on its own name, through its EAC setter role */
export const AGENT_SETTER_KEYS = ["x-price", "x-status"];
/** enough ETH for a handful of self-edits at today's gas (~52k gas each) */
const SELF_EDIT_STIPEND = parseEther("0.0001");
const ERC8004_MAINNET = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" as Address;

/**
 * ENSv2 side of births and deaths. The fleet is a subtree of `<parent>.eth` on
 * Ethereum mainnet (or a local fork of it for tests): each agent gets its own
 * resolver, records it cannot touch except its price and status, signed
 * ENSIP-28 consent for the accounts it operates, ENSIP-31 payment preferences,
 * and an ERC-8004 identity linked through ENSIP-25.
 */
export function ensNaming(cfg: Config, store: Store, opts: { ethRpc: string; parentLabel: string; register8004: boolean }): NamingPort {
  const breeder = privateKeyToAccount(cfg.BREEDER_KEY as Hex);
  const publicClient = createPublicClient({ chain: mainnet, transport: http(opts.ethRpc) });
  const wallet = createWalletClient({ chain: mainnet, transport: http(opts.ethRpc), account: breeder });
  const hederaChainId = cfg.HEDERA_NETWORK === "mainnet" ? 295 : 296;

  const ctx = (): FleetContext =>
    createFleetContext({
      publicClient: publicClient as never,
      breeder: wallet as never,
      parentLabel: opts.parentLabel,
      fleetRegistry: (store.get("ens-fleet-registry") as Address | null) ?? undefined,
      onTx: (tx) => store.addDecision("breeder", `ens:${tx.op}`, { hash: tx.hash, gasUsed: tx.gasUsed.toString() }, null),
    });

  return {
    async spawn(row: AgentRow, endpoint: string) {
      const c = ctx();
      const agentKey = store.agentKeyHex(row.label) as Hex;
      const agent = privateKeyToAccount(agentKey);
      const name = `${row.label}.${opts.parentLabel}.eth`;
      const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 365 * 86_400);
      // the agent itself consents to being listed as operating these accounts
      const proofs = await Promise.all(
        [hederaChainId, 8453].map((accountChainId) =>
          signEnsip28Consent({ signer: agent, name, ensChainId: 1, accountChainId, expiresAt }),
        ),
      );
      const g = row.genome;
      const context =
        g.species === "merchant"
          ? `Sells chat completions to other agents over x402 on Hedera (${describeGenome(g)}). Seeded once, never topped up; wound down if it stops paying its way.`
          : `Provides liquidity on SaucerSwap V2 and lives on the fees (${describeGenome(g)}). Wound down if it stops paying its way.`;
      const text: Record<string, string> = {
        ...ensip26Records({ context, endpoints: g.species === "merchant" ? { web: endpoint } : {} }),
        ...ensip27Class("Agent"),
        "x-species": row.species,
        "x-genome": JSON.stringify(g),
        "x-generation": String(row.generation),
        "x-parent": row.parent ? `${row.parent}.${opts.parentLabel}.eth` : "",
        "x-books": `hedera:${cfg.HEDERA_NETWORK}/${row.booksTopic}`,
        "x-account": `hedera:${cfg.HEDERA_NETWORK}/${row.accountId}`,
        "x-price": g.species === "merchant" ? String(g.priceMicros) : "",
        "x-status": "alive",
      };
      const data: Record<string, Hex> = {
        ...ensip28Records(proofs),
        "payment-preference": ensip31PaymentPreference([
          { chainId: hederaChainId, asset: hederaEntityToEvmAddress(cfg.net.usdc.tokenId) },
          { chainId: hederaChainId, asset: null },
        ]),
      };
      const spawned = await spawnAgent(c, {
        label: row.label,
        agentAddress: agent.address,
        text,
        data,
        agentSetterKeys: AGENT_SETTER_KEYS,
      });
      const txs = spawned.txs.map((t) => t.hash as string);

      if (opts.register8004) {
        try {
          const file = build8004RegistrationFile({
            name,
            description: context,
            ensName: name,
            endpoints: g.species === "merchant" ? { web: endpoint } : {},
            x402Support: g.species === "merchant",
          });
          const reg = await register8004Agent({
            publicClient: publicClient as never,
            registrant: wallet as never,
            registry: ERC8004_MAINNET,
            agentURI: `data:application/json;base64,${Buffer.from(JSON.stringify(file)).toString("base64")}`,
            agentWallet: agent,
          });
          // agent-context quotes the ENSIP-25 key, so any resolver can find and verify the registration
          const link = await link8004ToEns(c, {
            label: row.label,
            chainId: 1,
            registry: ERC8004_MAINNET,
            agentId: reg.agentId,
            context: (key) => `${context}
On-chain identity: ERC-8004 ${key}`,
          });
          txs.push(...reg.txs.map((t) => t.hash as string), link.tx.hash);
          store.set(`erc8004:${row.label}`, reg.agentId.toString());
        } catch (e) {
          store.addDecision(row.label, "erc8004-failed", { error: publicError(e) }, null);
        }
      }

      // a little ETH so the agent can pay for its own record edits
      if (g.species === "merchant") {
        const hash = await wallet.sendTransaction({ to: agent.address, value: SELF_EDIT_STIPEND });
        await publicClient.waitForTransactionReceipt({ hash });
        txs.push(hash);
      }
      return { name, txs };
    },

    async prune(label: string) {
      const { tx } = await pruneAgent(ctx(), label);
      return { txs: [tx.hash] };
    },

    async agentSetPrice(label: string, agentKeyHex: `0x${string}`, priceMicros: number) {
      const agentWallet = createWalletClient({ chain: mainnet, transport: http(opts.ethRpc), account: privateKeyToAccount(agentKeyHex) });
      const r = await updateOwnRecord(ctx(), agentWallet as never, label, "x-price", String(priceMicros));
      return r.tx.hash;
    },
  };
}

/**
 * One-time: register `<parent>.eth`, attach the fleet registry under it and give
 * the parent its own records (what the fleet is, where its directory lives).
 */
export async function ensSetup(
  cfg: Config,
  store: Store,
  opts: { ethRpc: string; parentLabel: string; durationDays: number; fleetTopic: string; waitSeconds?: (s: number) => Promise<void> },
): Promise<{ registry: Address; txs: string[] }> {
  const breeder = privateKeyToAccount(cfg.BREEDER_KEY as Hex);
  const publicClient = createPublicClient({ chain: mainnet, transport: http(opts.ethRpc) });
  const wallet = createWalletClient({ chain: mainnet, transport: http(opts.ethRpc), account: breeder });
  const ctx = createFleetContext({ publicClient: publicClient as never, breeder: wallet as never, parentLabel: opts.parentLabel });
  const txs: string[] = [];
  if (!store.get("ens-parent-registered")) {
    if (await isParentAvailable(ctx)) {
      const r = await registerParent(ctx, { durationSeconds: opts.durationDays * 86_400, waitSeconds: opts.waitSeconds });
      txs.push(...r.txs.map((t) => t.hash));
    }
    store.set("ens-parent-registered", "1");
  }
  const reg = await ensureFleetRegistry(ctx);
  txs.push(...reg.txs.map((t) => t.hash));
  store.set("ens-fleet-registry", reg.registry);
  if (!store.get("ens-parent-records")) {
    const pr = await setParentRecords(ctx, {
      text: {
        description: "Going Concern: a fleet of agent-businesses that have to earn their keep. Insolvent agents are pruned from this subtree; profitable ones fund children.",
        url: cfg.PUBLIC_URL,
        "agent-endpoint[web]": `${cfg.PUBLIC_URL}/.well-known/agents.json`,
        "x-fleet-topic": `hedera:${cfg.HEDERA_NETWORK}/${opts.fleetTopic}`,
        class: "Group",
      },
    });
    txs.push(...pr.txs.map((t) => t.hash));
    store.set("ens-parent-records", pr.resolver);
  }
  return { registry: reg.registry, txs };
}
