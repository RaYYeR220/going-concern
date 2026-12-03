import { describe, expect, it } from "vitest";
import { TRANSFER_FUNGIBLE_TOKEN_TOOL, TRANSFER_HBAR_TOOL } from "@hashgraph/hedera-agent-kit/plugins";
import { TreasuryPolicy } from "../src/treasury.js";

class Probe extends TreasuryPolicy {
  check(method: string, rawParams: unknown): boolean {
    return this.shouldBlockPreToolExecution({ rawParams } as never, method) as boolean;
  }
}

const USDC = "0.0.456858";
const probe = () => new Probe({ HBAR: 10, [USDC]: 5 }, () => new Set(["0.0.100", "0.0.200"]));

describe("TreasuryPolicy", () => {
  it("lets an allowlisted transfer under the cap through", () => {
    const p = probe();
    expect(p.check(TRANSFER_HBAR_TOOL, { transfers: [{ accountId: "0.0.100", amount: 4 }] })).toBe(false);
    expect(p.refusals).toHaveLength(0);
  });

  it("refuses a recipient outside the family", () => {
    const p = probe();
    expect(p.check(TRANSFER_HBAR_TOOL, { transfers: [{ accountId: "0.0.666", amount: 1 }] })).toBe(true);
    expect(p.refusals[0]?.reason).toMatch(/not on the allowlist/);
  });

  it("refuses once the rolling 24h cap would be exceeded", () => {
    const p = probe();
    expect(p.check(TRANSFER_FUNGIBLE_TOKEN_TOOL, { tokenId: USDC, transfers: [{ accountId: "0.0.200", amount: 3 }] })).toBe(false);
    expect(p.check(TRANSFER_FUNGIBLE_TOKEN_TOOL, { tokenId: USDC, transfers: [{ accountId: "0.0.200", amount: 3 }] })).toBe(true);
    expect(p.refusals.at(-1)?.reason).toMatch(/cap 5 would be exceeded/);
  });

  it("fails closed on anything it cannot read", () => {
    const p = probe();
    expect(p.check(TRANSFER_HBAR_TOOL, undefined)).toBe(true);
    expect(p.check(TRANSFER_HBAR_TOOL, { transfers: [{ accountId: "0.0.100", amount: "lots" }] })).toBe(true);
    expect(p.check(TRANSFER_FUNGIBLE_TOKEN_TOOL, { tokenId: "0.0.1", transfers: [{ accountId: "0.0.100", amount: 1 }] })).toBe(true);
    expect(p.check(TRANSFER_HBAR_TOOL, { transfers: [{ accountId: "0.0.100", amount: -5 }] })).toBe(true);
  });
});

describe("TreasuryPolicy estates", () => {
  it("exempts an estate from the cap but never from the allowlist", () => {
    const p = probe();
    expect(p.check(TRANSFER_FUNGIBLE_TOKEN_TOOL, { tokenId: USDC, transfers: [{ accountId: "0.0.200", amount: 50 }], transactionMemo: "estate of g0-alder" })).toBe(false);
    expect(p.check(TRANSFER_FUNGIBLE_TOKEN_TOOL, { tokenId: USDC, transfers: [{ accountId: "0.0.666", amount: 1 }], transactionMemo: "estate of g0-alder" })).toBe(true);
  });
});
