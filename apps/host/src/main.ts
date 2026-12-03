import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { apiRoutes } from "./api.js";
import { merchantRoutes } from "./merchant.js";
import { boot } from "./runtime.js";
import { loadPorts } from "./ports.js";

const rt = await boot(loadPorts);
const { ports } = rt;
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
  if (makerRunning || epochRunning) return;
  makerRunning = true;
  try {
    for (const a of fleet.alive().filter((x) => x.species === "maker")) {
      // the same per-agent lock as the audit's wind-down and price review: never two actors on one account
      await fleet
        .withLock(a.label, async () => {
          const r = fleet.runtime(a.label);
          if (r) await ports.maker.tick(r);
        })
        .catch((e) => console.error(`maker ${a.label}`, e));
    }
  } finally {
    makerRunning = false;
  }
}, 10 * 60_000);

// queued HCS writes (a sale that settled while a topic write hiccupped) are retried until they land
setInterval(() => void fleet.flushOutboxes().catch(() => undefined), 30_000);
