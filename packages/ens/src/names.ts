import { type Hex, bytesToHex, labelhash, namehash } from "viem";
import { normalize, packetToBytes } from "viem/ens";

/** DNS wire-format encoding, the `bytes name` every ENSv2 setter and the UR take. */
export const dnsEncode = (name: string): Hex => bytesToHex(packetToBytes(normalize(name)));

export const nodeOf = (name: string): Hex => namehash(normalize(name));

/** `labelhash` as the uint256 "anyId" ENSv2 registries accept. */
export const labelId = (label: string): bigint => BigInt(labelhash(normalize(label)));

export const childName = (label: string, parentName: string): string =>
  normalize(`${label}.${parentName}`);

export { labelhash, namehash, normalize };
