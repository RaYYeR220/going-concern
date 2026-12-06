#!/usr/bin/env -S npx tsx
/**
 * Independent check of a Going Concern fleet, from public data only.
 *
 *   npx tsx apps/verifier/src/main.ts --network mainnet --fleet-topic 0.0.xxxx
 *
 * 1. reads the fleet's public topic: every birth, death and epoch report
 * 2. rebuilds each agent's books from its own topic, and checks every claimed
 *    sale and cost against the Hedera mirror node and Base
 * 3. sums every network fee each account paid, straight from the mirror node
 * 4. lists any money that entered the fleet after genesis that is neither
 *    revenue nor a transfer between fleet accounts ("never topped up")
 * Exit code 1 if any claim fails to verify or a top-up is found.
 */
import { DUST, Mirror, SAUCERSWAP_V2, classifierFor, findTopUps, payerProvenance, readFleet, rebuildBooks, splitDust, toMirrorTxId, type Books } from "@going-concern/audit";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1] ?? "");
const network = args.get("network") ?? "mainnet";
const fleetTopic = args.get("fleet-topic");
if (!fleetTopic) {
  console.error("usage: verify --network mainnet|testnet --fleet-topic 0.0.x [--base-rpc url]");
  process.exit(2);
}
const mirror = new Mirror(`https://${network}.mirrornode.hedera.com`);
const USDC = network === "testnet" ? "0.0.429274" : "0.0.456858";
const baseRpc = args.get("base-rpc") ?? "https://base-rpc.publicnode.com";
const FACILITATOR_FEE_PAYERS = new Set(["0.0.10571514", "0.0.7162784"]); // Blocky402 mainnet, testnet

const usd = (m: bigint) => `${m < 0n ? "-" : ""}$${(Number(m < 0n ? -m : m) / 1e6).toFixed(4)}`;

const history = await readFleet(mirror, fleetTopic);
const classify = classifierFor(history);
console.log(`fleet topic ${fleetTopic} · breeder ${history.breeder} · genesis ${history.genesisAt ?? "—"} · ${history.members.length} agents ever · ${history.epochs.length} epochs\n`);

let failures = 0;
const booked = new Set<string>();
const rows: { m: (typeof history.members)[number]; b: Books }[] = [];
for (const m of history.members) {
  const b = await rebuildBooks(mirror, { agent: m.label, accountId: m.account, evm: m.evm, topicId: m.books, baseRpc, usdcTokenId: USDC, classify });
  rows.push({ m, b });
  // only sales proven to come from someone else may explain an inflow
  for (const e of b.entries)
    if (e.entry.kind === "revenue" && e.verdict === "verified" && (e.chainClass === "external" || e.chainClass === "demo")) booked.add(toMirrorTxId(e.entry.txRef));
  failures += b.unverified;
  if (b.errors) console.log(`    ! ${m.label}: ${b.errors} lookup(s) failed (sources unavailable); rerun to complete`);
}

console.log("agent              status  revenue(ext)  revenue(demo)  vendor     network    operating  claims  unverified  payers");
for (const { m, b } of rows) {
  const claims = b.entries.filter((e) => e.entry.kind === "revenue" || e.entry.kind === "cost").length;
  console.log(
    [
      m.label.padEnd(18),
      (m.diedAt ? "dead" : "alive").padEnd(7),
      usd(b.revenueExternal).padStart(12),
      usd(b.revenueDemo).padStart(14),
      usd(b.vendorCosts).padStart(9),
      usd(b.networkFees).padStart(10),
      usd(b.operatingProfit).padStart(10),
      String(claims).padStart(7),
      String(b.unverified).padStart(11),
      String(b.externalPayers.length).padStart(7),
    ].join(" "),
  );
  for (const e of b.entries) {
    if ((e.entry.kind === "revenue" || e.entry.kind === "cost") && !["verified", "pending"].includes(e.verdict)) {
      console.log(`    ✗ seq ${e.seq} ${e.entry.kind} ${e.entry.category} ${e.entry.txRef}: ${e.verdict} (${e.why ?? ""})`);
    }
  }
}

const inflows = await findTopUps(mirror, history, booked, FACILITATOR_FEE_PAYERS, new Set(SAUCERSWAP_V2[network === "testnet" ? "testnet" : "mainnet"]), USDC);
const { material: topUps, dust } = splitDust(inflows);
console.log(`\ntop-ups after genesis: ${topUps.length}`);
for (const t of topUps) console.log(`    ✗ ${t.account} ← ${t.from} ${t.asset} ${t.amount} (${t.tx})`);
failures += topUps.length;
if (dust.length) {
  const tinybar = dust.filter((d) => d.asset === "HBAR").reduce((a, d) => a + BigInt(d.amount), 0n);
  console.log(`unsolicited dust (≤${DUST.hbarTinybar} tinybar each, not capital): ${dust.length} inflows, ${tinybar} tinybar in all, from ${[...new Set(dust.map((d) => d.from))].join(", ")}`);
}

const total = rows.reduce(
  (a, { b }) => ({ rev: a.rev + b.revenueExternal, cost: a.cost + b.vendorCosts + b.networkFees, op: a.op + b.operatingProfit }),
  { rev: 0n, cost: 0n, op: 0n },
);
const payers = new Set(rows.flatMap(({ b }) => b.externalPayers));
// provenance: an outside payer whose money came from the fleet or the builder is not an outside payer
const fleetIds = new Set([history.breeder, ...history.members.map((m) => m.account)]);
const controlled = new Set([...fleetIds, ...history.builderAccounts, ...history.demoAccounts]);
// every payment the audit counted as outside revenue, grouped by the payer the chain names
const revenueByPayer = new Map<string, Set<string>>();
for (const { b } of rows)
  for (const e of b.entries)
    if (e.entry.kind === "revenue" && e.verdict === "verified" && e.chainClass === "external" && e.chainCounterparty) {
      const set = revenueByPayer.get(e.chainCounterparty) ?? new Set<string>();
      set.add(toMirrorTxId(e.entry.txRef));
      revenueByPayer.set(e.chainCounterparty, set);
    }
if (revenueByPayer.size) console.log("\noutside payers and where their money came from:");
for (const [payer, txs] of revenueByPayer) {
  // only Hedera accounts can be traced here; anything else is reported as unchecked, never passed
  const pr = /^\d+\.\d+\.\d+$/.test(payer) ? await payerProvenance(mirror, payer, controlled, txs).catch(() => null) : null;
  if (!pr) {
    console.log(`    ? ${payer}: provenance could not be checked`);
    failures++;
    continue;
  }
  const flag = pr.builderFunded ? "✗" : pr.conclusive ? "·" : "?";
  const note = pr.builderFunded ? "  ← funded by the fleet or the builder" : pr.conclusive ? "" : "  (not every counted payment was found in the scanned history: inconclusive)";
  console.log(`    ${flag} ${payer} (${txs.size} payment${txs.size === 1 ? "" : "s"}) funded by ${pr.fundedBy.join(", ") || "unknown"}${note}`);
  if (pr.builderFunded || !pr.conclusive) failures++;
}
console.log(`\nfleet: external revenue ${usd(total.rev)} from ${payers.size} payers · costs ${usd(total.cost)} · operating ${usd(total.op)}`);
console.log(failures === 0 ? "\nOK: every claim verified on chain, no top-ups." : `\nFAIL: ${failures} problem(s).`);
process.exit(failures === 0 ? 0 : 1);
