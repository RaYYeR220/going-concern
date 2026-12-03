/**
 * Boots a local anvil fork of Ethereum mainnet for the suite.
 *
 *   - ANVIL_RPC_URL=http://127.0.0.1:8545  reuse an anvil you started yourself:
 *       anvil --fork-url https://ethereum-rpc.publicnode.com --port 8545
 *   - FORK_URL=...       upstream RPC (default publicnode, falls back to llamarpc)
 *   - FORK_BLOCK=...     pin the fork block
 *
 * Nothing is ever sent to mainnet itself: every write goes to the fork.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    rpcUrl: string;
  }
}

const UPSTREAMS = [process.env.FORK_URL, "https://ethereum-rpc.publicnode.com", "https://eth.llamarpc.com"].filter(Boolean) as string[];

async function rpc(url: string, method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });

let anvil: ChildProcess | undefined;

export default async function setup(project: TestProject) {
  if (process.env.ANVIL_RPC_URL) {
    project.provide("rpcUrl", process.env.ANVIL_RPC_URL);
    return;
  }
  let upstream: string | undefined;
  for (const u of UPSTREAMS) {
    try {
      if ((await rpc(u, "eth_chainId")) === "0x1") {
        upstream = u;
        break;
      }
    } catch {
      /* try next */
    }
  }
  if (!upstream) throw new Error("no reachable mainnet RPC for the fork");
  const port = await freePort();
  const args = ["--fork-url", upstream, "--port", String(port), "--silent"];
  if (process.env.FORK_BLOCK) args.push("--fork-block-number", process.env.FORK_BLOCK);
  anvil = spawn("anvil", args, { stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    try {
      if ((await rpc(url, "eth_chainId")) === "0x1") break;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 500));
    if (i === 119) throw new Error("anvil did not start");
  }
  console.log(`[anvil] fork of ${upstream} at ${url}`);
  project.provide("rpcUrl", url);
  return () => {
    anvil?.kill();
  };
}
