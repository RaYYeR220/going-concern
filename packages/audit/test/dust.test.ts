import { describe, expect, it } from "vitest";
import { splitDust, type Inflow } from "../src/fleet.js";

const inflow = (amount: string, asset = "HBAR"): Inflow => ({ account: "0.0.2", from: "0.0.9", tx: `t${amount}`, at: "0", asset, amount });

describe("unsolicited dust is not a top-up", () => {
  it("sets apart 1-tinybar spam and keeps real money as a top-up", () => {
    const r = splitDust([inflow("1"), inflow("1"), inflow("100000000")]);
    expect(r.dust).toHaveLength(2);
    expect(r.material.map((x) => x.amount)).toEqual(["100000000"]);
  });
  it("negative control: many small inflows that add up to real money all count as top-ups", () => {
    const salami = Array.from({ length: 200 }, () => inflow("10000")); // 0.02 HBAR in 10k-tinybar slices
    const r = splitDust(salami);
    expect(r.dust).toHaveLength(0);
    expect(r.material).toHaveLength(200);
  });
  it("negative control: a USDC inflow above the dust line is a top-up", () => {
    const r = splitDust([inflow("11", "0.0.456858")]);
    expect(r.material).toHaveLength(1);
  });
});
