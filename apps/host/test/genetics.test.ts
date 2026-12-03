import { describe, expect, it } from "vitest";
import { BOUNDS, GENESIS, mutate, nextLabel } from "../src/genetics.js";
import { fitDecision } from "../src/books.js";

describe("genetics", () => {
  it("never mutates a genome outside its hard bounds", () => {
    for (const g0 of GENESIS) {
      let g = g0;
      for (let i = 0; i < 2000; i++) {
        g = mutate(g, 0.9);
        if (g.species === "merchant") {
          expect(g.priceMicros).toBeGreaterThanOrEqual(BOUNDS.merchant.priceMicros[0]);
          expect(g.priceMicros).toBeLessThanOrEqual(BOUNDS.merchant.priceMicros[1]);
          expect(g.maxTokens).toBeLessThanOrEqual(BOUNDS.merchant.maxTokens[1]);
        } else {
          expect(g.widthBps).toBeGreaterThanOrEqual(BOUNDS.maker.widthBps[0]);
          expect(g.widthBps).toBeLessThanOrEqual(BOUNDS.maker.widthBps[1]);
          expect(g.deployFrac).toBeLessThanOrEqual(BOUNDS.maker.deployFrac[1]);
        }
      }
    }
  });

  it("never reuses a label", () => {
    const used = new Set<string>();
    for (let i = 0; i < 40; i++) used.add(nextLabel(1, used));
    expect(used.size).toBe(40);
  });
});

describe("decision records", () => {
  it("shorten the rationale, never the JSON, to fit one HCS chunk", () => {
    const msg = fitDecision({ t: "decision", rationale: "x".repeat(5000), to: 1234 });
    expect(Buffer.byteLength(msg)).toBeLessThanOrEqual(1000);
    expect(JSON.parse(msg).to).toBe(1234);
  });
});
