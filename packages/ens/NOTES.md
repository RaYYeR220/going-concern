# @going-concern/ens: notes

The fleet namespace on ENSv2 (Ethereum mainnet): one `.eth` parent, a
UserRegistry under it, and one PermissionedResolver per agent. The whole
lifecycle is tested on an anvil fork of mainnet:

```
pnpm --filter @going-concern/ens test        # boots its own fork (publicnode, falls back to llamarpc)
ANVIL_RPC_URL=http://127.0.0.1:8545 pnpm --filter @going-concern/ens test   # reuse a running fork:
#   anvil --fork-url https://ethereum-rpc.publicnode.com --port 8545
# FLEET_LABEL=<label> (default going-concern)   FORK_BLOCK=<n>   SKIP_REMOTE_ACCOUNT_CHAINS=1
```

The suite has 16 tests. It registers the parent, attaches the registry and spawns agents. It runs positive and negative EAC checks, agent-to-agent sharing and ERC-8004 + ENSIP-25. It resolves through the Universal Resolver with consent checks, then covers prune, re-spawn, and expiry with revive.

## Layout

```
<label>.eth                    ETHRegistry token, owner = breeder (REGISTRATION_ROLE_BITMAP)
 ├─ resolver: PermissionedResolver (class=Group, records on the parent node only, NO default record)
 └─ subregistry: UserRegistry  breeder = every root role (REGISTRAR, UNREGISTER, RENEW, …)
     └─ <agent>               token owner = agent address, roleBitmap 0
         └─ resolver: its own PermissionedResolver
              breeder: every root role (EAC_ALL_ROLES)
              agent:   ROLE_SET_TEXT on keccak256(key) for agentSetterKeys only
              agent:   (opt-in) root ROLE_SET_DATA_ADMIN, the "data drawer", needed to share rights
```

Spawning takes 3 transactions:
1. `VerifiableFactory.deployProxy(PermissionedResolverImpl, salt, initialize(grants, setText/setData calls))`
2. `resolver.multicall(grantSetterRoles(...))`
3. `UserRegistry.register(label, agent, 0, resolver, 0, expiry)`

Pruning is a single `unregister(labelhash)`.

## Addresses (mainnet, from `@ensdomains/ensjs@5.4.0` `addEnsContracts`; all have code on the fork)

| contract | address |
|---|---|
| Universal Resolver (proxy) | `0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe` |
| UniversalHelper | `0x46AE127D14683Ac74eF151e46ae2117A1A25C676` |
| ETHRegistry (`.eth` PermissionedRegistry) | `0xf60aba43E1f7F3DAB1186Ff03B561401C9Df85E2` |
| ETHRegistrar | `0xD6D8369e55c94Ae8AFA714E6cF7AB5bE54D5CC81` |
| VerifiableFactory (resolvers) | `0x77510ba162dfeA3d8989E3f0928a691B345730D2` |
| PermissionedResolver impl | `0x565b0F456a04Ac9b48758190e90030623Cff57C5` |
| UserRegistry factory | `0x6B9BCAAd92b05ED24D3e01950048B73E8633053F` |
| UserRegistry impl | `0x3269b830b61b3186Dc6d2f57Cab118E2FBC3E2df` |
| USDC (registration payment) | `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` |
| ERC-8004 IdentityRegistry (v2.0.0) | `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` |
| Chainlink ETH/USD (gas report only) | `0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419` |

Hedera USDC is HTS `0.0.456858`, which maps to `0x000000000000000000000000000000000006f89a`. It is computed by `hederaEntityToEvmAddress`, not typed in.

## EAC role constants (deployed sources, branch `deploy/mainnet-v2-20261002`)

Each role takes one nybble. An admin role is the base role `<< 128`. Holding an admin bit lets the holder grant and revoke both the role and its admin on that resource (`withAdminRolesApplied`). A resource can have at most 15 holders per role.

Registry (`RegistryRoles`):

| role | value | scope |
|---|---|---|
| REGISTRAR | `1<<0` | root |
| REGISTER_RESERVED | `1<<4` | root |
| SET_PARENT | `1<<8` | root |
| UNREGISTER | `1<<12` | root or token |
| RENEW | `1<<16` | root or token (root needed to revive an expired label) |
| SET_SUBREGISTRY | `1<<20` | root or token |
| SET_RESOLVER | `1<<24` | root or token |
| CAN_TRANSFER_ADMIN | `(1<<28)<<128` | token owner only |
| WAS_RESERVED | `1<<32` | tag |
| SET_URI | `1<<36` | root |
| CAN_NAME | `1<<120` | root |
| UPGRADE | `1<<124` | root |

The `.eth` owner receives `REGISTRATION_ROLE_BITMAP` = SET_SUBREGISTRY + its admin, SET_RESOLVER + its admin, and CAN_TRANSFER_ADMIN.

Resolver (`ResolverRoles`):

| role | value | scope |
|---|---|---|
| SET_ADDRESS | `1<<0` | root or one coin type |
| SET_TEXT | `1<<4` | root or one key |
| SET_CONTENTHASH | `1<<8` | root only |
| SET_ABI | `1<<12` | root or one content type |
| SET_INTERFACE | `1<<16` | root or one interface id |
| SET_NAME | `1<<20` | root only |
| SET_DATA | `1<<24` | root or one key |
| LINK | `1<<28` | root only |
| CAN_NAME | `1<<120` | root |
| UPGRADE | `1<<124` | root |

The resource for a key is `keccak256(bytes(key))`, and for a coin type it is `keccak256(abi.encode(coinType))`. `EAC_ALL_ROLES` = `0x1111…1111` (64 nybbles).

## Gas (measured on the fork, block 26549206; ETH/USD 1523.56 from Chainlink)

| op | txs | gas (avg) | gas (min-max) | $ @0.07 gwei | $ @0.5 gwei |
|---|---|---|---|---|---|
| parent.approve (USDC) | 1 | 55,558 | | 0.0059 | 0.0423 |
| parent.commit | 1 | 45,426 | | 0.0048 | 0.0346 |
| parent.register | 1 | 228,256 | | 0.0243 | 0.1739 |
| fleetRegistry.deploy | 1 | 203,487 | | 0.0217 | 0.1550 |
| parent.setSubregistry | 1 | 57,580 | | 0.0061 | 0.0439 |
| fleetRegistry.setParent | 1 | 80,876 | | 0.0086 | 0.0616 |
| parent.resolver.deploy (3 records) | 1 | 394,038 | | 0.0420 | 0.3002 |
| parent.setResolver | 1 | 40,468 | | 0.0043 | 0.0308 |
| agent.resolver.deploy (~20 records incl. ENSIP-28 proofs) | 5 | 1,730,127 | 1,717,128-1,751,590 | 0.1845 | 1.3180 |
| agent.resolver.grants (3 keys, or 4 with an extra grant) | 5 | 197,442 | 91,096-268,328 | 0.0211 | 0.1504 |
| agent.register (subname) | 5 | 117,708 | 85,924-125,663 | 0.0126 | 0.0897 |
| agent.update.text (agent edits x-price) | 3 | 52,057 | | 0.0056 | 0.0397 |
| agent.shareRight | 1 | 87,508 | | 0.0093 | 0.0667 |
| peer.write (data key) | 1 | 69,138 | | 0.0074 | 0.0527 |
| revokeRight | 1 | 38,524 | | 0.0041 | 0.0293 |
| erc8004.register (on-chain data: URI) | 2 | 753,588 | | 0.0804 | 0.5741 |
| erc8004.setAgentWallet | 1 | 50,428 | | 0.0054 | 0.0384 |
| agent.link8004 (ENSIP-25 key + new agent-context) | 2 | 204,720 | | 0.0218 | 0.1560 |
| parent.writeChildLineage | 1 | 114,402 | | 0.0122 | 0.0871 |
| agent.prune (unregister) | 1 | 73,008 | | 0.0078 | 0.0556 |
| breeder.grant | 1 | 91,120 | | 0.0097 | 0.0694 |
| agent.renew | 1 | 41,802 | | 0.0045 | 0.0318 |
| **whole test run** | 38 | 13,970,797 | | **1.49** | 10.64 |

Budget at 0.07 gwei and $1524/ETH, where 1M gas is about $0.107:

- **Parent setup:** about 1.10M gas, roughly $0.12. Add 8.000021 USDC for one year, or 0.6137 USDC for the 28-day minimum.
- **One agent, fully dressed:** about 3.0M gas, roughly $0.32. That is spawn at 2.05M plus ERC-8004 with a data: URI at 0.75M plus the ENSIP-25 link at 0.2M.
- **Pruning:** about $0.008 per prune.
- **What $5 buys:** about 47M gas, enough for the parent plus about 14 fully dressed agents.

Ways to bring the cost down:

- Use an `https://` or `ipfs://` agentURI instead of `data:`. The data URI's storage dominates the 8004 cost.
- Register the agent in 8004 before spawning, then put the ENSIP-25 key and the context into the deploy's records. This saves the link transaction.
- Pass `subregistry` and `resolver` to `registerParent`, which saves `setSubregistry` and `setResolver`.

## Gotchas found on the fork

1. **`goingconcern.eth` is taken.** It is a v1 name owned by `0xE1A4…29B4` (`xiaobai888.eth`) with a v1 expiry of 1808444039 (2027-04). On v2 it is `RESERVED` (status 1) with expiry 1813800839, so `ETHRegistrar.isAvailable("goingconcern")` returns false. The fleet label is a parameter. `going-concern`, `goingconcernhq`, `thegoingconcern` and `goingconcernfleet` were available at the fork block.
2. **Key-scoped grants cannot go in the resolver initializer.** `initialize` runs with `msg.sender = VerifiableFactory`. Only `_checkRoles` is skipped while initializing; `grantSetterRoles` still checks the caller's admin, so it reverts. Root grants and record writes do work in the initializer, so a spawn is 3 transactions, not 1.
3. **Resolver grants cover every name on that resolver.** That is why each agent gets its own resolver.
4. **Agent-to-agent sharing.** Admin rights exist only on the root resource, one per role type:
   - `grantSetterRoles` grants the plain role.
   - Generic `grantRoles` always reverts with `EACCannotGrantRoles`.
   - `initialize` grants only at root.

   So an agent can re-share a key only if it is root admin of that role type on the resolver. The design gives the agent root `SET_DATA_ADMIN` on its own resolver (the data drawer). It can then `shareRight` single data keys with peers and revoke them again. Text records (identity, endpoints, genome, ENSIP-25) stay breeder-only. Sharing a text key reverts with `EACCannotGrantRoles` (tested).

   Caveat (tested by simulation): a data admin can also revoke the breeder's root data roles. It cannot touch the text roles. Grant `agentDataAdmin` only to agents whose keys the fleet operator runs.
5. **The parent agent writing a child's lineage record** is a breeder grant: `extraSetterGrants: [{ account: parentAgent, text: ['x-lineage'] }]` at spawn. It is not an agent-to-agent share.
6. **A pruned or expired name falls back to the nearest ancestor's resolver.**
   - `findResolver` returns the parent's resolver with `offset > 0`.
   - The parent resolver has no record for the child and no default record (`getRecordId(0x00) == 0`, asserted), so every text key resolves empty and viem `getEnsText` returns null.
   - Never write a default (`0x00`) record on the parent resolver.
   - `resolveAgent` reports `ownResolver: false, exists: false`.
7. **`unregister` does not clear the orphaned resolver's records.** Re-spawning deploys a new resolver with a fresh salt, so nothing stale comes back. `unregister` bumps the EAC version, so the old agent has no roles on the new token, and it has none on the new resolver either (both tested).
8. **Expiry is free pruning.** A label past its expiry stops resolving with no transaction. Bringing it back needs root `RENEW`, which the breeder holds (`renewAgent`, tested).
9. **The registry checks ERC1155 acceptance on mint.** Owners must be plain EOAs or ERC1155 receivers. Anvil's default key `0xf39F…2266` has an EIP-7702 delegation on mainnet whose code rejects `onERC1155Received`, so `register` reverts with empty data. The tests use fresh keys. Check that the mainnet breeder key has no delegation.
10. **ERC-8004 has two addresses with code on mainnet.**
    - The canonical mainnet registry is `0x8004A169…a432` (erc-8004-contracts README). `0x8004A818…BD9e` is the testnet address but also has code on mainnet, behind the same implementation `0x7274…9c02`. Do not use it for mainnet ENSIP-25 keys.
    - `register` uses `_safeMint`, so the registrant must accept ERC721.
    - `agentWallet` defaults to the registrant. When the breeder pays, `setAgentWallet` needs the agent's EIP-712 signature with a deadline of at most 5 minutes (`register8004Agent({ agentWallet })` handles it).
11. **ENSIP-28 details.**
    - The consent domain `chainId` is the chain the name lives on (1). The typehash and both domain separators match the spec (asserted).
    - Hedera accounts must be ECDSA alias addresses.
    - `verifyEnsip28Consent` checks code on the account's own chain (Hedera 295 via Hashio, Base 8453) to choose ERC-1271 or ecrecover.
    - A proof copied to another name or chain fails (tested).
12. **The v2 Universal Resolver accepts `resolve(name, multicall([...]))`.** `resolveAgent` reads everything in 3 `eth_call` rounds: the records, then the ENSIP-25 keys and account lists, then the proofs.
13. **The recon gas estimates were 2-4x too high.** Commit is 45k (not 127k), `.eth` register 228k (not 680k), UserRegistry deploy 203k (not 903k), subname register 86-126k (not 493-604k), and a bare-ish resolver deploy 394k (not 790k).
14. **publicnode refuses archive state.** A fork left idle for a while can crash anvil on its next state read ("Archive requests require a personal token"), so the suite boots a fresh fork each run.
15. **The commitment wait.** `registerParent` waits `MIN_COMMITMENT_AGE + 1` seconds. On mainnet this is a real sleep of about 61 s; the tests warp time instead.

## API (src/index.ts)

- `createFleetContext({ publicClient, breeder, parentLabel, onTx? })` returns a `FleetContext`. `fleetNamespace(ctx)` returns the same functions bound to it.
- `registerParent(ctx, { durationSeconds, label?, subregistry?, resolver?, waitSeconds? })`
- `deployFleetRegistry(ctx)`, `ensureFleetRegistry(ctx)`, `setParentRecords(ctx, { text, data })`
- `spawnAgent(ctx, { label, agentAddress, text, data, agentSetterKeys, agentDataSetterKeys?, agentDataAdmin?, extraSetterGrants?, expiry? })`
- `pruneAgent(ctx, label)`, `renewAgent(ctx, label, expiry)`
- `updateOwnRecord(ctx, agentWallet, label, key, value, kind?)`, `setRecordAs`, `setAgentRecords`, `grantRecordRights`
- `shareRight(ctx, { fromAgent, fromLabel, toAgent, key, kind })`, `revokeRight`, `canWrite`
- `resolveAgent(client, name, { accountClients?, registrations?, now? })` returns `ResolvedAgent`, with ENSIP-25 checked on both sides and ENSIP-28 consents verified.
- ENSIP helpers:
  - ENSIP-25: `ensip25Key`
  - ENSIP-26: `ensip26Records`
  - ENSIP-27: `ensip27Class`
  - ENSIP-28: `ensip28Accounts`, `ensip28Records`, `signEnsip28Consent`, `verifyEnsip28Consent`
  - ENSIP-31: `ensip31PaymentPreference`, `parseEnsip31PaymentPreference`
  - ERC-7930: `encodeErc7930`, `decodeErc7930List`
  - Hedera: `hederaEntityToEvmAddress`
- ERC-8004: `register8004Agent`, `build8004RegistrationFile`, `toDataUri`, `link8004ToEns`, `check8004RegistrySide`
