import type { MakerPort, NamingPort } from "./breeder.js";

/**
 * Adapters to the ENS naming package and the maker package. Filled in once
 * both packages are wired; until then the host runs with the offline ports.
 */
export async function loadPorts(): Promise<{ naming: NamingPort; maker: MakerPort }> {
  throw new Error("naming and maker adapters not wired yet");
}
