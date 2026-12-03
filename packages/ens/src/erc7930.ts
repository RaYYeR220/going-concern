import { type Address, type Hex, concatHex, getAddress, hexToBytes, numberToHex, size, toHex } from "viem";

/**
 * ERC-7930 Interoperable Address, version 1, eip155 chain type only:
 *
 *   0x0001 (version) | 0x0000 (chainType eip155) | refLen (1 byte) |
 *   chainRef (chain id, big-endian, no leading zero bytes) | addrLen (1 byte) | addr
 *
 * A zero-length address is a bare chain identifier (ENSIP-31: the chain's
 * native asset).
 */
export interface Erc7930Entry {
  chainId: number;
  /** null = chain identifier only (native asset) */
  address: Address | null;
}

const VERSION = "0x0001";
const EIP155 = "0x0000";

export function encodeErc7930({ chainId, address }: Erc7930Entry): Hex {
  if (!Number.isSafeInteger(chainId) || chainId <= 0) throw new Error(`bad chain id ${chainId}`);
  const ref = numberToHex(chainId); // minimal big-endian (no leading zero bytes)
  const refPadded = (ref.length % 2 === 1 ? `0x0${ref.slice(2)}` : ref) as Hex;
  const refLen = size(refPadded);
  const addr: Hex = address ? (address.toLowerCase() as Hex) : "0x";
  return concatHex([VERSION, EIP155, toHex(refLen, { size: 1 }), refPadded, toHex(size(addr), { size: 1 }), addr]);
}

/**
 * Parse a concatenation `E1 || E2 || …` of ERC-7930 v1 eip155 entries.
 * Returns null when anything is malformed (ENSIP-31: ignore the whole record).
 */
export function decodeErc7930List(value: Hex): Erc7930Entry[] | null {
  const b = hexToBytes(value);
  const out: Erc7930Entry[] = [];
  let i = 0;
  while (i < b.length) {
    if (i + 5 > b.length) return null;
    const version = (b[i]! << 8) | b[i + 1]!;
    const chainType = (b[i + 2]! << 8) | b[i + 3]!;
    if (version !== 1 || chainType !== 0) return null;
    const refLen = b[i + 4]!;
    i += 5;
    if (refLen === 0 || refLen > 32 || i + refLen + 1 > b.length) return null;
    if (b[i] === 0) return null; // leading zero byte: not minimal
    let chainId = 0n;
    for (let k = 0; k < refLen; k++) chainId = (chainId << 8n) | BigInt(b[i + k]!);
    i += refLen;
    const addrLen = b[i]!;
    i += 1;
    if (addrLen !== 0 && addrLen !== 20) return null;
    if (i + addrLen > b.length) return null;
    const address = addrLen === 0 ? null : getAddress(toHex(b.slice(i, i + addrLen)));
    i += addrLen;
    if (chainId > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    out.push({ chainId: Number(chainId), address });
  }
  return out;
}
