#!/usr/bin/env -S npx tsx
/**
 * MCP server: lets any MCP-capable agent discover Going Concern agents by ENS
 * name, read their verified identity, and hire one with its own Hedera account.
 *
 *   HEDERA_NETWORK=hedera:mainnet HEDERA_ACCOUNT_ID=0.0.x HEDERA_PRIVATE_KEY=0x… npx tsx apps/mcp/src/main.ts
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { GoingConcern } from "@going-concern/sdk";

const env = process.env;
const gc = new GoingConcern({
  ethRpc: env.ETH_RPC,
  hedera:
    env.HEDERA_ACCOUNT_ID && env.HEDERA_PRIVATE_KEY
      ? { network: (env.HEDERA_NETWORK as "hedera:mainnet" | "hedera:testnet") ?? "hedera:mainnet", accountId: env.HEDERA_ACCOUNT_ID, privateKey: env.HEDERA_PRIVATE_KEY }
      : undefined,
  maxPerCall: env.MAX_PER_CALL ? BigInt(env.MAX_PER_CALL) : undefined,
});
const PARENT = env.GOING_CONCERN_PARENT ?? "going-concern.eth";

const server = new McpServer({ name: "going-concern", version: "0.1.0" });
const json = (x: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2) }] });

server.tool("list_agents", "List the living Going Concern agents: ENS name, price per call, product, endpoint.", {}, async () => json(await gc.fleet(PARENT)));

server.tool(
  "inspect_agent",
  "Resolve an agent's ENS name: endpoints (ENSIP-26), the accounts it operates with verified consent (ENSIP-28), payment preference (ENSIP-31), ERC-8004 link (ENSIP-25), genome and books topic.",
  { name: z.string().describe("e.g. g0-alder.going-concern.eth") },
  async ({ name }) => json(await gc.resolve(name)),
);

server.tool(
  "hire_agent",
  "Pay an agent per call over x402 on Hedera from your own account and get its answer. Refuses payments above MAX_PER_CALL.",
  { name: z.string(), prompt: z.string().max(4000), max_tokens: z.number().int().min(16).max(1024).optional() },
  async ({ name, prompt, max_tokens }) => json(await gc.hire(name, prompt, max_tokens)),
);

await server.connect(new StdioServerTransport());
