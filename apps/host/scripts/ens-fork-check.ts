/**
 * End-to-end check of the host's ENS naming adapter against a local fork of
 * Ethereum mainnet (real ENSv2 contracts). Needs `anvil --fork-url <mainnet rpc>`
 * on ETH_RPC. Nothing here touches a real network.
 */
import { createTestClient, http, parseEther, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrivateKey } from "@hiero-ledger/sdk";
import { resolveAgent } from "@going-concern/ens";
import { createPublicClient } from "viem";
import { loadConfig } from "../src/config.js";
import { ensNaming, ensSetup } from "../src/naming.js";
import { Store, type AgentRow } from "../src/store.js";
import { fundUsdc } from "../../../packages/ens/test/helpers.js";

const ETH_RPC = process.env.ETH_RPC ?? "http://127.0.0.1:8545";
const PARENT = process.env.ENS_PARENT ?? `gc-check-${randomBytes(3).toString("hex")}`;
const breederKey = generatePrivateKey();
const breeder = privateKeyToAccount(breederKey);
const test = createTestClient({ chain: mainnet, transport: http(ETH_RPC), mode: "anvil" });
await test.setBalance({ address: breeder.address, value: parseEther("1") });
await fundUsdc(ETH_RPC, "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", breeder.address, 20_000_000n);

const cfg = loadConfig({ ...process.env, HEDERA_NETWORK: "mainnet", BREEDER_KEY: breederKey, VAULT_KEY: randomBytes(32).toString("hex"), UPSTREAM: "telnyx" });
const store = new Store(mkdtempSync(join(tmpdir(), "gc-ens-")), cfg.VAULT_KEY);

const setup = await ensSetup(cfg, store, {
  ethRpc: ETH_RPC,
  parentLabel: PARENT,
  durationDays: 28,
  fleetTopic: "0.0.123456",
  waitSeconds: async (s) => {
    await test.increaseTime({ seconds: s });
    await test.mine({ blocks: 1 });
  },
});
console.log(`parent ${PARENT}.eth registry ${setup.registry} (${setup.txs.length} txs)`);

const agentKey = PrivateKey.generateECDSA();
const keyHex = `0x${agentKey.toStringRaw()}` as Hex;
const row: AgentRow = {
  label: "g0-check",
  generation: 0,
  parent: null,
  species: "merchant",
  genome: { species: "merchant", upstream: "telnyx/llama-3.3-70b", priceMicros: 5000, maxTokens: 512, priceStep: 1.2, reserveRatio: 0.4, product: "general" },
  evm: privateKeyToAccount(keyHex).address,
  accountId: "0.0.9999999",
  booksTopic: "0.0.7777777",
  status: "alive",
  bornAt: new Date().toISOString(),
  diedAt: null,
  causeOfDeath: null,
  ensName: null,
};
store.insertAgent(row, keyHex);
const naming = ensNaming(cfg, store, { ethRpc: ETH_RPC, parentLabel: PARENT, register8004: true });
const born = await naming.spawn(row, "https://example.invalid/a/g0-check/v1/chat/completions");
console.log(`spawned ${born.name} (${born.txs.length} txs), 8004 id ${store.get("erc8004:g0-check")}`);

const priceTx = await naming.agentSetPrice("g0-check", keyHex, 6200);
console.log(`agent edited its own x-price: ${priceTx}`);

const client = createPublicClient({ chain: mainnet, transport: http(ETH_RPC) });
const r = await resolveAgent(client as never, born.name);
const ok =
  r.exists &&
  r.endpoints.web?.includes("/a/g0-check/") &&
  r.text["x-price"] === "6200" &&
  r.accounts.filter((a) => a.valid).length === 2 &&
  (r.paymentPreference ?? []).some((e) => e.chainId === 295) &&
  r.registrations.some((x) => x.verified);
console.log(JSON.stringify({ exists: r.exists, endpoints: r.endpoints, price: r.text["x-price"], accounts: r.accounts.map((a) => [a.chainId, a.valid, a.method]), pay: r.paymentPreference, registrations: r.registrations.map((x) => [x.chainId, x.agentId, x.verified]) }, null, 1));

await naming.prune("g0-check");
const gone = await resolveAgent(client as never, born.name);
console.log(`after prune: exists=${gone.exists}`);
console.log(ok && !gone.exists ? "ENS ADAPTER OK" : "ENS ADAPTER FAILED");
process.exit(ok && !gone.exists ? 0 : 1);
