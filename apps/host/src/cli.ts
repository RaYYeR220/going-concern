import { describeGenome } from "./genetics.js";
import { microsToTinybar } from "@going-concern/audit";
import { boot, offlinePorts } from "./runtime.js";
import { loadPorts } from "./ports.js";
import type { Seed } from "./breeder.js";

const cmd = process.argv[2];
const ports = await loadPorts().catch(() => offlinePorts);
const rt = await boot(ports);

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
      hederaTinybar: await microsToTinybar(BigInt(process.env.SEED_MERCHANT_HBAR_MICROS ?? "600000")),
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
  case "epoch": {
    const r = await rt.breeder.epoch();
    console.log(JSON.stringify(r, null, 2));
    break;
  }
  default:
    console.log("usage: cli <status|genesis|epoch>");
}
process.exit(0);
