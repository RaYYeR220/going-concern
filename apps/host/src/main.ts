import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { apiRoutes } from "./api.js";
import { merchantRoutes } from "./merchant.js";
import { boot, offlinePorts } from "./runtime.js";
import { loadPorts } from "./ports.js";

const ports = await loadPorts().catch((e) => {
  console.warn(`ports unavailable, running offline: ${(e as Error).message}`);
  return offlinePorts;
});
const rt = await boot(ports);
const { cfg, fleet, breeder } = rt;

const app = new Hono();
app.get("/health", (c) => c.json({ ok: true, network: cfg.net.caip2, alive: fleet.alive().length }));
app.route("/", merchantRoutes(fleet));
app.route("/", apiRoutes(fleet, breeder, rt.demo, rt.fleetTopic));

serve({ fetch: app.fetch, port: cfg.PORT }, (info) => {
  console.log(`going concern host on :${info.port} (${cfg.net.caip2}), breeder ${rt.breederAccount.accountId}, fleet topic ${rt.fleetTopic}`);
});

// ---- schedulers ---------------------------------------------------------------
const EPOCH_MS = cfg.EPOCH_HOURS * 3_600_000;
let epochRunning = false;
async function maybeEpoch() {
  if (epochRunning || !rt.store.get("genesis-at")) return;
  const last = rt.store.get("last-epoch-at") ?? rt.store.get("genesis-at")!;
  if (Date.now() - Date.parse(last) < EPOCH_MS) return;
  epochRunning = true;
  try {
    const r = await breeder.epoch();
    console.log(`epoch ${r.epoch} done: ${JSON.stringify(r.actions)}`);
  } catch (e) {
    console.error("epoch failed", e);
  } finally {
    epochRunning = false;
  }
}
setInterval(maybeEpoch, 60_000);

let makerRunning = false;
setInterval(async () => {
  if (makerRunning) return;
  makerRunning = true;
  try {
    for (const a of fleet.alive().filter((x) => x.species === "maker")) {
      const r = fleet.runtime(a.label);
      if (r) await ports.maker.tick(r).catch((e) => console.error(`maker ${a.label}`, e));
    }
  } finally {
    makerRunning = false;
  }
}, 10 * 60_000);
