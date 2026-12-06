import { describeGenome } from "./genetics.js";
import { microsToTinybar } from "@going-concern/audit";
import { boot } from "./runtime.js";
import { ensSetup } from "./naming.js";
import { loadPorts } from "./ports.js";
import type { Seed } from "./breeder.js";

const cmd = process.argv[2];
const rt = await boot(loadPorts);

switch (cmd) {
  case "status": {
    for (const a of rt.store.listAgents()) {
      console.log(`${a.status.padEnd(5)} ${a.label.padEnd(16)} ${a.accountId.padEnd(14)} books ${a.booksTopic}  ${describeGenome(a.genome)}`);
    }
    console.log(`fleet topic ${rt.fleetTopic}, breeder ${rt.breederAccount.accountId}`);
    break;
  }
  case "genesis": {
    if (rt.store.get("genesis-at")) throw new Error("genesis already happened; the fleet is never re-seeded");
    // per-agent seed, sized for the ~$30 budget: merchants live on Base USDC for upstream, makers on Hedera inventory
    const merchantSeed: Seed = {
      hederaTinybar: await microsToTinybar(BigInt(process.env.SEED_MERCHANT_HBAR_MICROS ?? "1000000")),
      hederaUsdcMicros: 0n,
      baseUsdcMicros: BigInt(process.env.SEED_MERCHANT_BASE_MICROS ?? "1000000"),
    };
    const makerSeed: Seed = {
      hederaTinybar: await microsToTinybar(BigInt(process.env.SEED_MAKER_HBAR_MICROS ?? "3000000")),
      hederaUsdcMicros: BigInt(process.env.SEED_MAKER_USDC_MICROS ?? "2000000"),
      baseUsdcMicros: BigInt(process.env.SEED_MAKER_BASE_MICROS ?? "300000"),
    };
    const born = await rt.breeder.genesis((g) => (g.species === "merchant" ? merchantSeed : makerSeed));
    for (const a of born) console.log(`born ${a.label} ${a.accountId} books ${a.booksTopic}`);
    break;
  }
  case "ens-setup": {
    if (!process.env.ETH_RPC || !process.env.ENS_PARENT) throw new Error("set ETH_RPC and ENS_PARENT");
    const r = await ensSetup(rt.cfg, rt.store, {
      ethRpc: process.env.ETH_RPC,
      parentLabel: process.env.ENS_PARENT,
      durationDays: Number(process.env.ENS_DAYS ?? 60),
      fleetTopic: rt.fleetTopic,
      // on a local fork, block time only moves when a block is mined: warp past the commitment age instead of sleeping
      waitSeconds: /127\.0\.0\.1|localhost/.test(process.env.ETH_RPC)
        ? async (s: number) => {
            const rpc = (method: string, params: unknown[]) =>
              fetch(process.env.ETH_RPC!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
            await rpc("evm_increaseTime", [s]);
            await rpc("evm_mine", []);
          }
        : undefined,
    });
    console.log(`fleet registry ${r.registry}`);
    for (const tx of r.txs) console.log(tx);
    break;
  }
  case "force-birth": {
    // testnet only: exercise a parent-funded birth (treasury policy, seeding) without waiting for a profitable epoch
    if (rt.cfg.HEDERA_NETWORK !== "testnet") throw new Error("force-birth is testnet-only");
    const parent = rt.fleet.runtime(process.argv[3] ?? "");
    if (!parent) throw new Error("usage: force-birth <living parent label>");
    const { mutate } = await import("./genetics.js");
    const child = await rt.breeder.birth({
      genome: mutate(parent.row.genome),
      generation: parent.row.generation + 1,
      parent,
      seed: { hederaTinybar: await microsToTinybar(60_000n), hederaUsdcMicros: 0n, baseUsdcMicros: 0n },
      reason: "testnet: forced birth",
    });
    console.log(`born ${child.label} ${child.accountId} from ${parent.row.label}`);
    break;
  }
  case "name": {
    // register the ENS name of any living agent that did not get one at birth (the audit retries this too)
    for (const row of rt.fleet.alive()) {
      if (row.ensName) continue;
      const art = rt.fleet.runtime(row.label);
      if (!art) continue;
      console.log(`${row.label}: ${(await rt.breeder.nameAgent(row.label, art.ledger)) ?? "failed (noted on its books)"}`);
    }
    break;
  }
  case "epoch": {
    const r = await rt.breeder.epoch();
    console.log(JSON.stringify(r, null, 2));
    break;
  }
  default:
    console.log("usage: cli <status|genesis|ens-setup|name|epoch>");
}
process.exit(0);
