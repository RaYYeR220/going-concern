import type { CounterpartyClass } from "@going-concern/core";
import type { Fleet } from "./fleet.js";

/**
 * Who paid? Only payers the builder does not control count as revenue.
 * Builder-controlled accounts are listed explicitly (breeder, demo buyers),
 * every fleet agent (alive or dead) is internal.
 */
export function classifyPayer(fleet: Fleet, payer: string): CounterpartyClass {
  const controlled = new Set<string>(JSON.parse(fleet.store.get("builder-accounts") ?? "[]") as string[]);
  const demo = new Set<string>(JSON.parse(fleet.store.get("demo-accounts") ?? "[]") as string[]);
  if (demo.has(payer)) return "demo";
  if (controlled.has(payer)) return "internal";
  for (const a of fleet.store.listAgents()) {
    if (a.accountId === payer || a.evm.toLowerCase() === payer.toLowerCase()) return "internal";
  }
  return "external";
}

export function registerBuilderAccount(fleet: Fleet, accountId: string, kind: "builder" | "demo"): void {
  const key = kind === "demo" ? "demo-accounts" : "builder-accounts";
  const set = new Set<string>(JSON.parse(fleet.store.get(key) ?? "[]") as string[]);
  set.add(accountId);
  fleet.store.set(key, JSON.stringify([...set]));
}
