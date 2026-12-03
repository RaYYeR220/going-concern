import { randomInt } from "node:crypto";
import type { Genome, MakerGenome, MerchantGenome } from "@going-concern/core";

/** Hard bounds: no mutation and no model advice can push a genome outside these. */
export const BOUNDS = {
  merchant: {
    priceMicros: [1_000, 50_000] as const, // $0.001 – $0.05 per call
    maxTokens: [128, 1024] as const,
    priceStep: [1.05, 1.5] as const,
    reserveRatio: [0.2, 0.8] as const,
  },
  maker: {
    widthBps: [200, 8_000] as const, // ±1% … ±40%: small makers only break even on wide ranges
    rebalanceTriggerFrac: [0.05, 0.45] as const,
    volLookbackHours: [6, 72] as const,
    volMultiplier: [0.5, 4] as const,
    deployFrac: [0.3, 0.9] as const,
  },
};

const clamp = (x: number, [lo, hi]: readonly [number, number]) => Math.min(hi, Math.max(lo, x));
const jitter = (spread: number) => 1 + (randomInt(-1000, 1001) / 1000) * spread;
const pick = <T>(xs: readonly T[]): T => xs[randomInt(0, xs.length)] as T;

export function mutate(g: Genome, rate = 0.25): Genome {
  return g.species === "merchant" ? mutateMerchant(g, rate) : mutateMaker(g, rate);
}

function mutateMerchant(g: MerchantGenome, rate: number): MerchantGenome {
  const b = BOUNDS.merchant;
  return {
    species: "merchant",
    upstream: Math.random() < rate / 3 ? pick(["telnyx/llama-3.3-70b", "blockrun/gpt-4o-mini"] as const) : g.upstream,
    priceMicros: Math.round(clamp(g.priceMicros * jitter(rate * 1.6), b.priceMicros)),
    maxTokens: Math.round(clamp(g.maxTokens * jitter(rate), b.maxTokens)),
    priceStep: +clamp(g.priceStep * jitter(rate / 4), b.priceStep).toFixed(3),
    reserveRatio: +clamp(g.reserveRatio * jitter(rate), b.reserveRatio).toFixed(3),
    product: Math.random() < rate / 2 ? pick(["general", "hedera-explainer", "defi-brief"] as const) : g.product,
  };
}

function mutateMaker(g: MakerGenome, rate: number): MakerGenome {
  const b = BOUNDS.maker;
  return {
    species: "maker",
    widthBps: Math.round(clamp(g.widthBps * jitter(rate * 1.6), b.widthBps)),
    rebalanceTriggerFrac: +clamp(g.rebalanceTriggerFrac * jitter(rate), b.rebalanceTriggerFrac).toFixed(3),
    volLookbackHours: Math.round(clamp(g.volLookbackHours * jitter(rate), b.volLookbackHours)),
    volMultiplier: +clamp(g.volMultiplier * jitter(rate), b.volMultiplier).toFixed(3),
    deployFrac: +clamp(g.deployFrac * jitter(rate / 2), b.deployFrac).toFixed(3),
  };
}

/** Generation-0 genomes: two merchants with different products and prices, two makers with different widths. */
export const GENESIS: Genome[] = [
  { species: "merchant", upstream: "telnyx/llama-3.3-70b", priceMicros: 5_000, maxTokens: 512, priceStep: 1.2, reserveRatio: 0.4, product: "general" },
  { species: "merchant", upstream: "telnyx/llama-3.3-70b", priceMicros: 9_000, maxTokens: 768, priceStep: 1.15, reserveRatio: 0.5, product: "defi-brief" },
  { species: "maker", widthBps: 2_000, rebalanceTriggerFrac: 0.2, volLookbackHours: 24, volMultiplier: 1.5, deployFrac: 0.7 },
  { species: "maker", widthBps: 6_000, rebalanceTriggerFrac: 0.3, volLookbackHours: 48, volMultiplier: 2.5, deployFrac: 0.8 },
];

const WORDS = [
  "alder", "birch", "cedar", "larch", "rowan", "hazel", "aspen", "linden", "maple", "sorrel",
  "tansy", "yarrow", "fennel", "thyme", "basil", "clover", "heather", "bracken", "nettle", "teasel",
  "wren", "finch", "lark", "swift", "tern", "plover", "dunlin", "merlin", "kestrel", "heron",
  "flint", "slate", "shale", "ochre", "umber", "sienna", "cobalt", "pewter", "copper", "nickel",
  "tally", "quill", "abacus", "tithe", "scrip", "groat", "farthing", "guilder", "florin", "ducat",
];

/** Labels never repeat across the fleet's history: a pruned name is gone for good. */
export function nextLabel(generation: number, used: Set<string>): string {
  for (let i = 0; i < 500; i++) {
    const label = `g${generation}-${pick(WORDS)}`;
    if (!used.has(label)) return label;
  }
  return `g${generation}-${Date.now().toString(36)}`;
}

export function describeGenome(g: Genome): string {
  if (g.species === "merchant")
    return `${g.product} @ $${(g.priceMicros / 1e6).toFixed(4)}/call via ${g.upstream}, ≤${g.maxTokens} tok, reserve ${Math.round(g.reserveRatio * 100)}%`;
  return `range ±${(g.widthBps / 200).toFixed(1)}%, rebalance at ${Math.round(g.rebalanceTriggerFrac * 100)}% edge, vol×${g.volMultiplier} over ${g.volLookbackHours}h, deploy ${Math.round(g.deployFrac * 100)}%`;
}
