import { type Address, type LocalAccount, type PublicClient, parseEventLogs } from "viem";
import { erc8004IdentityAbi } from "./abis.js";
import { ensip25Key } from "./ensip.js";
import { type FleetContext, type TxRecord, type Wallet, sendTx, setAgentRecords } from "./fleet.js";

/** ERC-8004 registration file (type registration-v1). */
export interface Erc8004RegistrationFile {
  type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";
  name: string;
  description: string;
  image?: string;
  services: Array<{ name: string; endpoint: string; version?: string }>;
  x402Support?: boolean;
  active?: boolean;
  registrations?: Array<{ agentId: number | string; agentRegistry: string }>;
  supportedTrust?: string[];
}

export function build8004RegistrationFile(p: {
  name: string;
  description: string;
  ensName: string;
  image?: string;
  endpoints?: { web?: string; mcp?: string; a2a?: string };
  x402Support?: boolean;
  active?: boolean;
  registration?: { chainId: number; registry: Address; agentId: bigint | number };
  supportedTrust?: string[];
}): Erc8004RegistrationFile {
  const services: Erc8004RegistrationFile["services"] = [];
  if (p.endpoints?.web) services.push({ name: "web", endpoint: p.endpoints.web });
  if (p.endpoints?.a2a) services.push({ name: "A2A", endpoint: p.endpoints.a2a });
  if (p.endpoints?.mcp) services.push({ name: "MCP", endpoint: p.endpoints.mcp });
  services.push({ name: "ENS", endpoint: p.ensName, version: "v1" });
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: p.name,
    description: p.description,
    ...(p.image ? { image: p.image } : {}),
    services,
    x402Support: p.x402Support ?? false,
    active: p.active ?? true,
    ...(p.registration
      ? { registrations: [{ agentId: Number(p.registration.agentId), agentRegistry: `eip155:${p.registration.chainId}:${p.registration.registry}` }] }
      : {}),
    ...(p.supportedTrust ? { supportedTrust: p.supportedTrust } : {}),
  };
}

const b64encode = (s: string) => Buffer.from(s, "utf8").toString("base64");
const b64decode = (s: string) => Buffer.from(s, "base64").toString("utf8");

/** Fully on-chain agentURI: `data:application/json;base64,…` */
export const toDataUri = (file: object): string => `data:application/json;base64,${b64encode(JSON.stringify(file))}`;

export function parseDataUri(uri: string): unknown | undefined {
  const m = /^data:application\/json(;base64)?,(.*)$/s.exec(uri);
  if (!m) return undefined;
  try {
    return JSON.parse(m[1] ? b64decode(m[2]!) : decodeURIComponent(m[2]!));
  } catch {
    return undefined;
  }
}

/**
 * Register an agent in the ERC-8004 IdentityRegistry. `agentURI` may be a
 * function of the agentId so the registration file can carry its own
 * `registrations` entry: the id is predicted by simulation and, if another
 * registration lands first, fixed with setAgentURI.
 *
 * If `registrant` is not the agent (e.g. the breeder pays mainnet gas),
 * pass `agentWallet` (the agent's local account): it signs the registry's
 * EIP-712 AgentWalletSet so `agentWallet` metadata points at the agent.
 */
export async function register8004Agent(p: {
  publicClient: PublicClient;
  registrant: Wallet;
  registry: Address;
  agentURI: string | ((agentId: bigint) => string);
  agentWallet?: LocalAccount;
  onTx?: (tx: TxRecord) => void;
}): Promise<{ agentId: bigint; agentURI: string; txs: TxRecord[] }> {
  const ctx = { publicClient: p.publicClient, onTx: p.onTx };
  const uriFor = (id: bigint) => (typeof p.agentURI === "function" ? p.agentURI(id) : p.agentURI);
  const { result: predicted } = await p.publicClient.simulateContract({
    address: p.registry,
    abi: erc8004IdentityAbi,
    functionName: "register",
    args: [uriFor(0n)],
    account: p.registrant.account,
  });
  let agentURI = uriFor(predicted);
  const txs: TxRecord[] = [];
  const reg = await sendTx(ctx, p.registrant, "erc8004.register", { address: p.registry, abi: erc8004IdentityAbi, functionName: "register", args: [agentURI] });
  txs.push(reg.tx);
  const ev = parseEventLogs({ abi: erc8004IdentityAbi, eventName: "Registered", logs: reg.receipt.logs })[0];
  if (!ev) throw new Error("Registered event missing");
  const agentId = ev.args.agentId;
  if (agentId !== predicted && typeof p.agentURI === "function") {
    agentURI = uriFor(agentId);
    txs.push((await sendTx(ctx, p.registrant, "erc8004.setAgentURI", { address: p.registry, abi: erc8004IdentityAbi, functionName: "setAgentURI", args: [agentId, agentURI] })).tx);
  }

  if (p.agentWallet && p.agentWallet.address.toLowerCase() !== p.registrant.account.address.toLowerCase()) {
    const block = await p.publicClient.getBlock();
    const deadline = block.timestamp + 240n; // registry caps the deadline at now + 5 min
    const signature = await p.agentWallet.signTypedData({
      domain: { name: "ERC8004IdentityRegistry", version: "1", chainId: p.publicClient.chain!.id, verifyingContract: p.registry },
      types: {
        AgentWalletSet: [
          { name: "agentId", type: "uint256" },
          { name: "newWallet", type: "address" },
          { name: "owner", type: "address" },
          { name: "deadline", type: "uint256" },
        ],
      },
      primaryType: "AgentWalletSet",
      message: { agentId, newWallet: p.agentWallet.address, owner: p.registrant.account.address, deadline },
    });
    txs.push(
      (
        await sendTx(ctx, p.registrant, "erc8004.setAgentWallet", {
          address: p.registry,
          abi: [
            {
              type: "function",
              name: "setAgentWallet",
              stateMutability: "nonpayable",
              inputs: [
                { name: "agentId", type: "uint256" },
                { name: "newWallet", type: "address" },
                { name: "deadline", type: "uint256" },
                { name: "signature", type: "bytes" },
              ],
              outputs: [],
            },
          ],
          functionName: "setAgentWallet",
          args: [agentId, p.agentWallet.address, deadline, signature],
        })
      ).tx,
    );
  }
  return { agentId, agentURI, txs };
}

/**
 * ENS side of ENSIP-25: the breeder writes `agent-registration[<registry>][<id>] = "1"`
 * on the agent's name, optionally together with a new `agent-context` that
 * quotes the key (ENSIP-26 lets the context reference registrations, and
 * resolveAgent discovers links from it). One multicall tx.
 */
export async function link8004ToEns(
  ctx: FleetContext,
  p: { label: string; chainId: number; registry: Address; agentId: bigint; context?: (key: string) => string },
): Promise<{ key: string; tx: TxRecord }> {
  const key = ensip25Key(p.chainId, p.registry, p.agentId);
  const text: Record<string, string> = { [key]: "1" };
  if (p.context) text["agent-context"] = p.context(key);
  const { tx } = await setAgentRecords(ctx, p.label, { text, op: "agent.link8004" });
  return { key, tx };
}

export interface Registration8004Check {
  exists: boolean;
  owner?: Address;
  agentWallet?: Address;
  agentURI?: string;
  /** the registration file lists an ENS service whose endpoint is this name */
  namesThisEns: boolean;
  /** "data" = parsed on-chain data: URI; "offchain" = ipfs/https URI not fetched here */
  file: "data" | "offchain" | "unparseable" | "none";
}

export async function check8004RegistrySide(client: PublicClient, p: { registry: Address; agentId: bigint; ensName: string }): Promise<Registration8004Check> {
  try {
    const [owner, agentURI, agentWallet] = await Promise.all([
      client.readContract({ address: p.registry, abi: erc8004IdentityAbi, functionName: "ownerOf", args: [p.agentId] }),
      client.readContract({ address: p.registry, abi: erc8004IdentityAbi, functionName: "tokenURI", args: [p.agentId] }),
      client.readContract({ address: p.registry, abi: erc8004IdentityAbi, functionName: "getAgentWallet", args: [p.agentId] }),
    ]);
    if (!agentURI) return { exists: true, owner, agentWallet, agentURI, namesThisEns: false, file: "none" };
    if (!agentURI.startsWith("data:")) return { exists: true, owner, agentWallet, agentURI, namesThisEns: false, file: "offchain" };
    const file = parseDataUri(agentURI) as Partial<Erc8004RegistrationFile> | undefined;
    if (!file) return { exists: true, owner, agentWallet, agentURI, namesThisEns: false, file: "unparseable" };
    const services = file.services ?? (file as { endpoints?: Erc8004RegistrationFile["services"] }).endpoints ?? [];
    const namesThisEns = services.some((s) => s.name?.toLowerCase() === "ens" && s.endpoint?.toLowerCase() === p.ensName.toLowerCase());
    return { exists: true, owner, agentWallet, agentURI, namesThisEns, file: "data" };
  } catch {
    return { exists: false, namesThisEns: false, file: "none" };
  }
}


