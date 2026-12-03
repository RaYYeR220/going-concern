/**
 * Enhanced Access Control (EAC) role constants for ENSv2, copied from the
 * deployed sources (contracts-v2 branch `deploy/mainnet-v2-20261002`,
 * `RegistryRolesLib.sol` and `PermissionedResolverLib.sol`) and checked
 * against the fork in the test suite.
 *
 * Layout: one nybble per role. Regular roles live in the low 128 bits,
 * admin roles in the high 128 bits (admin = role << 128). An admin bit lets
 * the holder grant and revoke both the role and its admin on the same
 * resource (`EACBaseRolesLib.withAdminRolesApplied`).
 */

/** Every regular role and every admin role. */
export const EAC_ALL_ROLES = 0x1111111111111111111111111111111111111111111111111111111111111111n;
/** The EAC master resource: a role held here applies to every resource. */
export const EAC_ROOT_RESOURCE = 0n;

export const admin = (role: bigint): bigint => role << 128n;

/** PermissionedRegistry / UserRegistry roles. */
export const RegistryRoles = {
  /** register + reserve new labels. Root only. */
  REGISTRAR: 1n << 0n,
  /** promote a RESERVED label to REGISTERED. Root only. */
  REGISTER_RESERVED: 1n << 4n,
  /** set the canonical parent pointer. Root only. */
  SET_PARENT: 1n << 8n,
  /** unregister (burn) a label. Root or token. */
  UNREGISTER: 1n << 12n,
  /** extend expiry. Root or token. */
  RENEW: 1n << 16n,
  /** change a label's child registry. Root or token. */
  SET_SUBREGISTRY: 1n << 20n,
  /** change a label's resolver. Root or token. */
  SET_RESOLVER: 1n << 24n,
  /** admin-only: lets the token owner transfer the token. */
  CAN_TRANSFER_ADMIN: (1n << 28n) << 128n,
  /** tag: the label was promoted from RESERVED. Token only, not revocable. */
  WAS_RESERVED: 1n << 32n,
  SET_URI: 1n << 36n,
  CAN_NAME: 1n << 120n,
  UPGRADE: 1n << 124n,
} as const;

/** Roles the ETHRegistrar grants a new `.eth` owner on its token resource. */
export const ETH_REGISTRATION_ROLE_BITMAP =
  RegistryRoles.SET_SUBREGISTRY |
  admin(RegistryRoles.SET_SUBREGISTRY) |
  RegistryRoles.SET_RESOLVER |
  admin(RegistryRoles.SET_RESOLVER) |
  RegistryRoles.CAN_TRANSFER_ADMIN;

/** PermissionedResolver roles. Resource = keccak256(setter argument) or root. */
export const ResolverRoles = {
  /** address records. Root, or one coin type. */
  SET_ADDRESS: 1n << 0n,
  /** text records. Root, or one key. */
  SET_TEXT: 1n << 4n,
  /** contenthash. Root only. */
  SET_CONTENTHASH: 1n << 8n,
  /** ABI records. Root, or one content type. */
  SET_ABI: 1n << 12n,
  /** interface implementers. Root, or one interface id. */
  SET_INTERFACE: 1n << 16n,
  /** reverse name. Root only. */
  SET_NAME: 1n << 20n,
  /** ENSIP-24 data records. Root, or one key. */
  SET_DATA: 1n << 24n,
  /** linkToNode / linkToRecord. Root only. */
  LINK: 1n << 28n,
  CAN_NAME: 1n << 120n,
  UPGRADE: 1n << 124n,
} as const;

export type RecordKind = "text" | "data";

export const roleForKind = (kind: RecordKind): bigint =>
  kind === "text" ? ResolverRoles.SET_TEXT : ResolverRoles.SET_DATA;
