import { BaseMoney } from "./base.js";
import { Breeder, type MakerPort, type NamingPort } from "./breeder.js";
import { loadConfig, type Config } from "./config.js";
import { registerBuilderAccount } from "./counterparties.js";
import { DemoBuyer } from "./demo.js";
import { Fleet } from "./fleet.js";
import { clientFor, createBooksTopic, ensureCompleted, evmAddressOf, keyFromHex, type KeyedAccount } from "./hedera.js";
import { Store } from "./store.js";

export interface Runtime {
  cfg: Config;
  store: Store;
  fleet: Fleet;
  breeder: Breeder;
  breederAccount: KeyedAccount;
  fleetTopic: string;
  demo: DemoBuyer | null;
  baseMoney: BaseMoney;
}

/** Wires the host from the environment. Naming and maker ports are injected so each can be swapped or stubbed. */
export type Ports = { naming: NamingPort; maker: MakerPort };

export async function boot(makePorts: (cfg: Config, store: Store, fleet: Fleet) => Ports | Promise<Ports>, env = process.env): Promise<Runtime & { ports: Ports }> {
  const cfg = loadConfig(env);
  const store = new Store(cfg.DATA_DIR, cfg.VAULT_KEY);
  const fleet = new Fleet(cfg, store);
  const ports = await makePorts(cfg, store, fleet);

  const key = keyFromHex(cfg.BREEDER_KEY);
  const evm = evmAddressOf(key);
  const accountId = await fleet.mirror.accountForEvm(evm);
  if (!accountId) throw new Error(`breeder ${evm} has no Hedera ${cfg.HEDERA_NETWORK} account yet: send HBAR to that EVM address first`);
  const breederAccount: KeyedAccount = { accountId, key, evmAddress: evm };
  registerBuilderAccount(fleet, accountId, "builder");
  store.set("breeder-account", accountId);

  let fleetTopic = store.get("fleet-topic");
  if (!fleetTopic) {
    const c = clientFor(cfg.HEDERA_NETWORK, breederAccount);
    fleetTopic = (await createBooksTopic(c, key, "going concern fleet: births, deaths, epochs")).topicId;
    c.close();
    store.set("fleet-topic", fleetTopic);
  }

  const baseMoney = new BaseMoney(cfg.BASE_RPC, cfg.BREEDER_KEY as `0x${string}`);
  const breeder = new Breeder(fleet, breederAccount, baseMoney, ports.naming, ports.maker, fleetTopic);

  let demo: DemoBuyer | null = null;
  if (env.DEMO_BUYER_KEY) {
    const dk = keyFromHex(env.DEMO_BUYER_KEY);
    const did = await fleet.mirror.accountForEvm(evmAddressOf(dk));
    if (did) {
      registerBuilderAccount(fleet, did, "demo");
      await ensureCompleted(cfg.HEDERA_NETWORK, fleet.mirror, { accountId: did, key: dk, evmAddress: evmAddressOf(dk) }, accountId).catch(() => false);
      demo = new DemoBuyer(cfg, did, env.DEMO_BUYER_KEY, fleet.demoSecret);
    }
  }
  // finish anything a crash interrupted, and tell the world which payers are ours
  await breeder.recoverPending().catch((e) => console.error("recovery", e));
  await breeder.ensureBreederUsdc().catch(() => undefined);
  await breeder.declareBuilderAccounts().catch(() => undefined);
  return { cfg, store, fleet, breeder, breederAccount, fleetTopic, demo, baseMoney, ports };
}

/** Local runs without ENS or a maker module: every call is a visible no-op, never a fake success. */
export const offlinePorts: { naming: NamingPort; maker: MakerPort } = {
  naming: {
    async spawn() {
      throw new Error("ENS naming not configured on this host");
    },
    async prune() {
      return { txs: [] };
    },
    async agentSetPrice() {
      return null;
    },
  },
  maker: {
    async tick() {},
    async close() {},
    async positionValueMicros() {
      return 0n;
    },
  },
};
