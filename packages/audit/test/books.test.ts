import { beforeAll, describe, expect, it, vi } from "vitest";
import { encodeAbiParameters, keccak256, toHex, type Hex, type TransactionReceipt } from "viem";
import type { BookEntry } from "@going-concern/core";
import { Mirror, MirrorNotFound, type MirrorTx } from "../src/mirror.js";
import { rebuildBooks, type BaseReader } from "../src/books.js";

const AGENT = "0.0.5005";
const AGENT_EVM = "0x1111111111111111111111111111111111111111";
const VENDOR = "0x2222222222222222222222222222222222222222";
const USDC = "0.0.456858";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

/** A mirror node with a fixed set of transactions and one topic: no network. */
class FakeMirror extends Mirror {
  constructor(
    private readonly txs: Record<string, MirrorTx>,
    private readonly topic: string[],
    private readonly feeTxs: MirrorTx[],
  ) {
    super("http://fake");
  }
  override async transaction(id: string) {
    return this.txs[id.includes("@") ? id.replace("@", "-").replace(/\.(\d+)$/, "-$1") : id] ?? null;
  }
  override async topicMessages() {
    return this.topic.map((message, i) => ({ seq: i + 1, at: `1765000000.00000000${i}`, payer: AGENT, message }));
  }
  override async get<T>(path: string): Promise<T> {
    if (path.startsWith("/api/v1/transactions?")) return { transactions: this.feeTxs, links: { next: null } } as T;
    throw new MirrorNotFound(path);
  }
}

const usdcSale = (id: string, amount: number, to = AGENT): MirrorTx => ({
  transaction_id: id,
  consensus_timestamp: "1765000000.000000001",
  result: "SUCCESS",
  name: "CRYPTOTRANSFER",
  charged_tx_fee: 120_000,
  transfers: [],
  token_transfers: [
    { token_id: USDC, account: "0.0.9999", amount: -amount },
    { token_id: USDC, account: to, amount },
  ],
});

const entry = (e: Partial<BookEntry>): string =>
  JSON.stringify({
    t: "entry",
    v: 1,
    agent: "g0-alder",
    kind: "revenue",
    category: "inference-sale",
    amount: "5000",
    asset: { kind: "hts", tokenId: USDC, decimals: 6, symbol: "USDC" },
    chain: "hedera:mainnet",
    txRef: "0.0.10571514@1765000000.000000001",
    counterparty: "0.0.9999",
    counterpartyClass: "external",
    usdMicros: "5000",
    at: "2026-12-03T12:00:00.000Z",
    ...e,
  });

function baseReceipt(from: string, value: bigint, status: "success" | "reverted" = "success"): TransactionReceipt {
  const topic = keccak256(toHex("Transfer(address,address,uint256)"));
  const pad = (a: string) => (`0x${a.slice(2).toLowerCase().padStart(64, "0")}`) as Hex;
  return {
    status,
    logs: [
      {
        address: BASE_USDC.toLowerCase() as Hex,
        topics: [topic, pad(from), pad(VENDOR)],
        data: encodeAbiParameters([{ type: "uint256" }], [value]),
      },
    ],
  } as unknown as TransactionReceipt;
}

const opts = (o: Partial<Parameters<typeof rebuildBooks>[1]> = {}) => ({
  agent: "g0-alder",
  accountId: AGENT,
  evm: AGENT_EVM,
  topicId: "0.0.1",
  baseRpc: "",
  usdcTokenId: USDC,
  classify: () => "external" as const,
  ...o,
});

beforeAll(() => {
  // HBAR at $0.05 for fee valuation
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ priceUsd: 0.05 }), { status: 200 }));
});

describe("rebuildBooks", () => {
  const goodBase = ("0x" + "ab".repeat(32)) as Hex;
  const forgedBase = ("0x" + "cd".repeat(32)) as Hex;
  const base: BaseReader = {
    async getTransactionReceipt({ hash }) {
      if (hash === goodBase) return baseReceipt(AGENT_EVM, 2000n);
      if (hash === forgedBase) return baseReceipt("0x3333333333333333333333333333333333333333", 2000n);
      throw new Error("not found");
    },
  };

  const mirror = new FakeMirror(
    {
      "0.0.10571514-1765000000-000000001": usdcSale("0.0.10571514-1765000000-000000001", 5000),
      "0.0.10571514-1765000000-000000002": usdcSale("0.0.10571514-1765000000-000000002", 5000),
      "0.0.10571514-1765000000-000000003": usdcSale("0.0.10571514-1765000000-000000003", 5000, "0.0.7777"),
      "0.0.10571514-1765000000-000000004": { ...usdcSale("0.0.10571514-1765000000-000000004", 1), token_transfers: [{ token_id: "0.0.31337", account: "0.0.9999", amount: -1 }, { token_id: "0.0.31337", account: AGENT, amount: 1 }] },
    },
    [
      entry({}), // real sale
      entry({ txRef: "0.0.10571514@1765000000.000000002", amount: "9000", usdMicros: "9000" }), // NEGATIVE CONTROL: inflated amount
      entry({ txRef: "0.0.10571514@1765000000.000000003" }), // NEGATIVE CONTROL: the payment went to someone else
      entry({ txRef: "0.0.10571514@1765000000.000000099" }), // NEGATIVE CONTROL: tx does not exist
      entry({ kind: "cost", category: "upstream-inference", chain: "eip155:8453", amount: "2000", usdMicros: "2000", txRef: goodBase, counterparty: "x402.telnyx.com", counterpartyClass: "vendor", asset: { kind: "erc20", address: BASE_USDC, decimals: 6, symbol: "USDC" } }),
      entry({ kind: "cost", category: "upstream-inference", chain: "eip155:8453", amount: "2000", usdMicros: "2000", txRef: forgedBase, counterparty: "x402.telnyx.com", counterpartyClass: "vendor", asset: { kind: "erc20", address: BASE_USDC, decimals: 6, symbol: "USDC" } }), // NEGATIVE CONTROL: someone else paid
      entry({ txRef: "0.0.10571514@1765000000.000000004", asset: { kind: "hts", tokenId: "0.0.31337", decimals: 0, symbol: "JUNK" }, amount: "1", usdMicros: "1000000000" }), // NEGATIVE CONTROL: an airdropped junk token claimed as $1000
      entry({ usdMicros: "999999" }), // NEGATIVE CONTROL: the real sale booked twice, with an inflated value
      JSON.stringify({ t: "decision", v: 1, agent: "g0-alder", kind: "price-review" }),
    ],
    [
      { transaction_id: `${AGENT}-1765000000-000000010`, consensus_timestamp: "1", result: "SUCCESS", name: "CONSENSUSSUBMITMESSAGE", charged_tx_fee: 100_000, transfers: [], token_transfers: [] },
      { transaction_id: `0.0.1234-1765000000-000000011`, consensus_timestamp: "2", result: "SUCCESS", name: "CRYPTOTRANSFER", charged_tx_fee: 999_999, transfers: [], token_transfers: [] },
    ],
  );

  it("verifies real claims and rejects every forged one", async () => {
    const b = await rebuildBooks(mirror, opts({ baseClient: base }));
    const verdicts = b.entries.map((e) => e.verdict);
    expect(verdicts).toEqual(["verified", "mismatch", "mismatch", "missing", "verified", "mismatch", "mismatch", "mismatch"]);
    expect(b.revenueExternal).toBe(5000n);
    // the unproven cost still counts against the agent; the junk-token "sale" and the duplicate count for nothing
    expect(b.vendorCosts).toBe(4000n);
    expect(b.unverified).toBe(6);
  });

  it("counts only fees the agent itself paid, read from the mirror node", async () => {
    const b = await rebuildBooks(mirror, opts({ baseClient: base }));
    expect(b.networkFeesTinybar).toBe(100_000n);
    // 100k tinybar = 0.001 HBAR = $0.00005 at $0.05
    expect(b.networkFees).toBe(50n);
    expect(b.operatingProfit).toBe(5000n - 4000n - 50n);
  });

  it("values a sale at what the chain moved, and classifies the payer from the chain", async () => {
    const b = await rebuildBooks(mirror, opts({ baseClient: base, classify: (p) => (p === "0.0.9999" ? "demo" : "external") }));
    expect(b.revenueExternal).toBe(0n);
    expect(b.revenueDemo).toBe(5000n);
    expect(b.externalPayers).toEqual([]);
  });
});
