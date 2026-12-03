import type { Config } from "./config.js";
import { ensNaming } from "./naming.js";
import { makerPort } from "./makerPort.js";
import type { Fleet } from "./fleet.js";
import { offlinePorts, type Ports } from "./runtime.js";
import type { Store } from "./store.js";

/**
 * Real adapters when configured. ENS naming needs ETH_RPC (mainnet, or a local
 * fork of it for tests) and ENS_PARENT; without them the host runs with the
 * visible offline naming port.
 */
export function loadPorts(cfg: Config, store: Store, fleet: Fleet, env = process.env): Ports {
  const naming =
    env.ETH_RPC && env.ENS_PARENT
      ? ensNaming(cfg, store, { ethRpc: env.ETH_RPC, parentLabel: env.ENS_PARENT, register8004: env.ENS_8004 !== "0" })
      : offlinePorts.naming;
  const maker = env.MAKER === "off" ? offlinePorts.maker : makerPort(fleet);
  return { naming, maker };
}
